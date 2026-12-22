//! Race steering and traffic decisions, in metres in the car's local map.
use super::road_contacts::{HALF_LENGTH, HALF_WIDTH};
use super::{bot_pace, LivePlayer, Point, Room, MAX_SPEED_MPH};

// Signed offsets distinguish a committed pass from a shallow cover.
const DEFENSE_M: f64 = 1.25;
const PASS_M: f64 = 2.8;
const LANES: [f64; 2] = [-PASS_M, PASS_M];

pub(super) struct Rival {
    id: String,
    bot: bool,
    line: f64,
    lat: f64,
    lon: f64,
    speed: f64,
    slip: f64,
    bearing: f64,
}

pub(super) fn traffic(room: &Room) -> Vec<Rival> {
    room.players
        .values()
        .map(|live| (&live.player, live.pass_offset))
        .filter(|(p, _)| p.connected && p.health > 0 && p.mode == "drive" && p.altitude < 1.5)
        .map(|(p, line)| Rival {
            line,
            id: p.id.clone(),
            bot: p.bot,
            lat: p.lat,
            lon: p.lon,
            slip: p.lateral_mps,
            speed: p.speed_mph * 0.44704,
            bearing: p.bearing,
        })
        .collect()
}

#[derive(Clone, Copy)]
struct XY(f64, f64);

impl XY {
    fn along(self, other: Self, scale: f64) -> Self {
        Self(self.0 + other.0 * scale, self.1 + other.1 * scale)
    }
    fn dot(self, other: Self) -> f64 {
        self.0 * other.0 + self.1 * other.1
    }
    fn right(self) -> Self {
        Self(self.1, -self.0)
    }
    fn length(self) -> f64 {
        self.0.hypot(self.1)
    }
    fn unit(self) -> Self {
        let length = self.length().max(0.001);
        Self(self.0 / length, self.1 / length)
    }
    fn bearing(self) -> f64 {
        self.0.atan2(self.1).to_degrees().rem_euclid(360.0)
    }
}

// Sweep the two oriented footprints over the next fraction of a second.
// Centre-line clearance alone misses a rear quarter swinging across our
// nose. Intersect the overlap times on all four axes, including tyre slip.
fn closing_contact(d: XY, relative: XY, nose: XY, other: XY) -> Option<f64> {
    let mut enter: f64 = 0.0;
    let mut leave: f64 = 0.55;
    if d.dot(relative) >= 0.0 || d.dot(nose) < 0.5 {
        return None;
    }
    for axis in [nose, nose.right(), other, other.right()] {
        let radius =
            |f: XY| HALF_LENGTH * f.dot(axis).abs() + HALF_WIDTH * f.right().dot(axis).abs();
        let limit = radius(nose) + radius(other) + 0.28;
        let location = d.dot(axis);
        let rate = relative.dot(axis);
        if rate.abs() < 1e-6 {
            if location.abs() > limit {
                return None;
            }
            continue;
        }
        let a = (-limit - location) / rate;
        let b = (limit - location) / rate;
        enter = enter.max(a.min(b));
        leave = leave.min(a.max(b));
        if enter > leave {
            return None;
        }
    }
    Some(enter)
}

// Use the same frame on both sides of the apex. The road tangent can
// flip by 90 degrees in one tick while cars are still side by side.
struct Corner {
    apex: XY,
    entry: XY,
    exit: XY,
    sign: f64,
}

impl Corner {
    // Outside of a square bend is the union of the two outside half-planes.
    fn outside(&self, p: XY) -> f64 {
        let d = p.along(self.apex, -1.0);
        // Beyond the end of the incoming ray and before the outgoing
        // ray starts, the closest point on the racing line is the apex.
        if d.dot(self.entry) >= 0.0 && d.dot(self.exit) <= 0.0 {
            return d.length();
        }
        (-self.sign * d.dot(self.entry.right())).max(-self.sign * d.dot(self.exit.right()))
    }

    fn open_inside(&self, d: XY, velocity: XY, speed: f64) -> bool {
        let axis = self.entry.along(self.exit, 1.0).unit();
        let separation = d.dot(axis);
        // Only take an already open lane. Recheck projected clearance
        // every tick so a driver turning in early can close the door.
        (-7.0..15.0).contains(&separation)
            && d.length() < 20.0
            && self.outside(XY(0.0, 0.0)) < 0.9
            && self.outside(d) > 3.0
            && self.outside(d.along(velocity, 0.35)) > 2.6
            && velocity.dot(axis) > 0.6
            && speed < 21.0
    }
}

pub(super) fn plan(
    live: &mut LivePlayer,
    route: &[Point],
    start: usize,
    gate: usize,
    rivals: &[Rival],
) -> (f64, f64) {
    let car = &live.player;
    let mx = car.lat.to_radians().cos() * 111_320.0;
    let local = |p: &Point| XY((p.lon - car.lon) * mx, (p.lat - car.lat) * 111_320.0);
    let speed = car.speed_mph.max(0.0) * 0.44704;
    let mut target_speed = MAX_SPEED_MPH * bot_pace(&car.id) * 0.44704;

    // Project onto this checkpoint interval only: a nearby return leg
    // must never lure the driver past an uncredited gate.
    let mut segment = start;
    let mut closest = local(&route[start]);
    for i in start..gate {
        let a = local(&route[i]);
        let edge = local(&route[i + 1]).along(a, -1.0);
        let t = (-a.dot(edge) / edge.dot(edge).max(0.001)).clamp(0.0, 1.0);
        let p = a.along(edge, t);
        if p.dot(p) <= closest.dot(closest) {
            closest = p;
            segment = i;
        }
    }
    let forward = local(&route[segment + 1])
        .along(local(&route[segment]), -1.0)
        .unit();
    let right = XY(forward.1, -forward.0);
    let lateral = -closest.dot(right);
    let mut aim = local(&route[gate]);
    // Start winding on steering before a square corner. At city speeds
    // the rack and tyre response need more than six metres to rotate.
    let mut look = (speed * 0.85).clamp(8.5, 42.0);
    let mut distance = 0.0;
    let mut from = closest;
    let mut bend = false;
    let mut inside = None;
    let mut corner = None;
    for i in segment + 1..route.len() {
        let point = local(&route[i]);
        let edge = point.along(from, -1.0);
        let length = edge.length();
        if look > 0.0 && look <= length && i <= gate {
            aim = from.along(edge, look / length);
        }
        look -= length;
        distance += length;
        if distance > 155.0 || i + 1 == route.len() {
            break;
        }
        let entry = point.along(local(&route[i - 1]), -1.0);
        let exit = local(&route[i + 1]).along(point, -1.0);
        from = point;
        if entry.length() < 0.1 || exit.length() < 0.1 {
            continue;
        }
        let angle = entry
            .unit()
            .dot(exit.unit())
            .clamp(-1.0, 1.0)
            .acos()
            .to_degrees();
        if angle < 4.0 {
            continue;
        }
        // Brake to the tightest reachable corner, even across multiple
        // short segments. Leave space for steering rack travel and tyre slip.
        let entry_speed = (610.0 / angle).clamp(4.0, 53.0);
        let run = (distance - 6.5 - speed * 0.23).max(0.0);
        target_speed = target_speed.min((entry_speed.powi(2) + 24.0 * run).sqrt());
        if (65.0..=110.0).contains(&angle) && distance < 32.0 && corner.is_none() {
            corner = Some(Corner {
                apex: point,
                entry: entry.unit(),
                exit: exit.unit(),
                sign: exit.dot(entry.right()).signum(),
            });
        }
        if angle > 25.0 && inside.is_none() {
            inside = Some((distance, exit.dot(XY(entry.1, -entry.0)).signum()));
        }
        bend |= angle > 20.0 && distance < 18.0 + speed * 1.2;
    }

    // Keep checking the outgoing leg even if a checkpoint was at the apex.
    if corner.is_none() {
        for i in (1..=segment).rev() {
            let apex = local(&route[i]);
            if apex.length() > 15.0 {
                break;
            }
            let entry = apex.along(local(&route[i - 1]), -1.0).unit();
            let exit = local(&route[i + 1]).along(apex, -1.0).unit();
            if (-0.34..0.42).contains(&entry.dot(exit))
                && entry.length() > 0.9
                && exit.length() > 0.9
            {
                corner = Some(Corner {
                    apex,
                    entry,
                    exit,
                    sign: exit.dot(entry.right()).signum(),
                });
                break;
            }
        }
    }
    let mut contest = false;
    let mut inside_occupied = false;
    // Reserve a side until the rear bumper clears. Check both the present
    // and projected gap so a faster car arriving from behind blocks a merge.
    // The racing lines converge under braking, before the steering target
    // actually reaches the bend. Queue in track order through this zone.
    let braking_zone =
        inside.is_some_and(|(run, _)| run < 22.0 + speed * 0.6 + speed * speed / 24.0);
    let heading = car.bearing.to_radians();
    let nose = XY(heading.sin(), heading.cos());
    let own_velocity = XY(nose.0 * speed, nose.1 * speed).along(nose.right(), car.lateral_mps);
    let mut blocked = [false; 2];
    let mut alongside = false;
    let mut yield_lane = false;
    let mut hold_side = false;
    let mut pressured = false;
    let mut safe_to_defend = true;
    let mut space = [f64::INFINITY; 2];
    let on_grid = segment == 0 && closest.dot(forward) > 0.0;
    let mut launch_conflict = false;
    let mut stop_limit = f64::INFINITY;
    // Evaluate the opportunity at free-road pace. The following limit
    // still controls the pedals until the cars are laterally clear.
    let free_pace = target_speed;
    let mut leader = None;
    // Start looking for slower traffic before entering its braking zone.
    let horizon = (speed * 0.95).clamp(22.0, 42.0);
    for r in rivals {
        if r.id == car.id {
            continue;
        }
        let d = XY((r.lon - car.lon) * mx, (r.lat - car.lat) * 111_320.0);
        let gap = d.dot(forward);
        let side = lateral + d.dot(right);
        let (sin, cos) = (r.bearing - forward.bearing()).to_radians().sin_cos();
        let pace = r.speed * cos - r.slip * sin;
        let drift = r.speed * sin + r.slip * cos;
        let closing = speed - pace;
        let velocity = XY(forward.0 * pace, forward.1 * pace).along(right, drift);
        let mut yielding = false;
        if !on_grid && d.dot(d) < 35.0 * 35.0 {
            let other = XY(forward.0 * cos, forward.1 * cos).along(right, sin);
            let relative = velocity.along(own_velocity, -1.0);
            if let Some(time) = closing_contact(d, relative, nose, other) {
                // Clear the brake deadband while the cars are converging.
                let cap = velocity.dot(nose).max(0.0) + time * 1.5;
                target_speed = target_speed.min((cap - 1.5).max(0.0));
                yielding = true;
                inside_occupied = true;
                safe_to_defend = false;
            }
        }
        if let Some(turn) = &corner {
            if !yielding && turn.open_inside(d, velocity, speed) && d.length() > 3.6 {
                contest = true;
                // The outside car is in a separate corridor. Cars in our
                // corridor still impose their normal braking limits below.
                continue;
            }
            inside_occupied |= d.length() < 13.0 && turn.outside(d) < 2.5;
        }
        // At the apex the road tangent switches instantly, the chassis
        // doesn't. Keep a second following envelope in the car's frame.
        let ahead = d.dot(nose);
        let across = d.dot(XY(nose.1, -nose.0));
        if !on_grid
            && (bend || forward.dot(nose) < 0.94)
            && (0.5..12.0).contains(&ahead)
            && across.abs() < 3.8
        {
            let alignment = (r.bearing - car.bearing).to_radians().cos();
            let exit_speed = (r.speed * alignment).max(0.0);
            target_speed = target_speed.min((exit_speed + (ahead - 7.0) * 1.2).max(0.0));
        }
        // Browser cars can stop against a mapped wall in a single tick.
        // When passing a moving car, keep a full stopping distance until
        // the chassis has cleared its lane. Leave room for brake latency.
        let separation = side - lateral;
        let sideways = speed * nose.dot(right) + car.lateral_mps * nose.dot(forward);
        let projected = separation + (drift - sideways) * 0.55;
        // Above city speeds reserve extra lateral space for steering
        // corrections during the longer stop (8 cm per additional m/s).
        let reserve = 2.75 + (speed - 28.0).max(0.0) * 0.08;
        let clear_lane = live.pass_offset.abs() == PASS_M
            && separation.abs() > 2.35
            && projected * separation.signum() > reserve
            // A browser car can rebound during the approach. Allow for
            // lateral drift as we settle back onto the chosen passing line.
            && (side - live.pass_offset) * separation.signum() > reserve;
        if !r.bot && gap > 0.0 && gap < 115.0 && side.abs() < 5.0 && (braking_zone || !clear_lane) {
            let stop = (28.0 * (gap - 7.0).max(0.0)).sqrt();
            stop_limit = stop_limit.min(stop.max(4.0));
        }
        // A stationary grid car must not pull into a teammate already
        // coming through on its chosen side.
        if segment == 0
            && speed < 3.0
            && live.pass_offset.abs() == PASS_M
            && (-10.0..4.5).contains(&gap)
            && pace > speed + 1.0
            && (side - live.pass_offset).abs() < 2.0
        {
            launch_conflict = true;
        }
        let predicted = gap - closing * 1.2;
        // A fast car coming through may briefly run wide during the move.
        // Honour its declared line until both bumpers have cleared. A
        // centred car cannot claim the same lane by steering into it.
        if r.line.abs() == PASS_M
            && cos > 0.94
            && gap.max(predicted) > -10.0
            && gap.min(predicted) < 13.0
            && gap.abs() < 32.0
            && side * r.line.signum() > 1.0
        {
            let lane = usize::from(r.line > 0.0);
            blocked[lane] = true;
            safe_to_defend &= inside.is_none_or(|(_, sign)| sign != r.line.signum());
            if live.pass_offset == r.line && lateral.abs() < 1.4 && side.abs() > lateral.abs() + 1.0
            {
                yield_lane = true;
            }
        }
        let scan = if r.bot { horizon } else { horizon.max(36.0) };
        if gap.min(predicted) > scan || gap.max(predicted) < -32.0 {
            continue;
        }
        // Test lateral clearance at closest longitudinal approach as well
        // as now. Include sideways momentum after a glancing collision.
        let t = if closing.abs() < 0.1 {
            0.8
        } else {
            (gap / closing).clamp(0.0, 1.2)
        };
        let future = side + drift * t;
        let clearance = |lane: f64| (lane - lane.clamp(side.min(future), side.max(future))).abs();
        // A closely matched pursuer can attack under braking without a
        // large speed advantage. Cover early only if there is time to move.
        let attached = gap > -18.0 && closing < 0.4 && speed > 10.0;
        if (-32.0..-12.0).contains(&gap)
            && (closing < -1.5 || attached)
            && side.abs() < 2.0
            && predicted < -8.0
        {
            pressured = true;
        }
        // Don't cover the apex if a challenger already owns the inside.
        if let Some((_, sign)) = inside {
            if gap < 0.0
                && gap > -26.0
                && (side * sign).max(future * sign) >= 1.0
                && clearance(sign * DEFENSE_M) < 2.5
            {
                safe_to_defend = false;
            }
        }
        if gap.max(predicted) < -7.0 {
            continue;
        }
        safe_to_defend &= gap > 10.0 || clearance(0.0) > 3.6;
        // Two cars passing on opposite sides may each see an empty
        // centre lane. Hold their existing sides until the faster car
        // clears the other, including the time needed to unwind steering.
        hold_side |= !bend
            && !on_grid
            && lateral.abs() > 1.25
            && side * lateral < 0.0
            && side.abs() < 4.5
            && gap.min(predicted) < 12.0;
        let opposite = live.pass_offset.abs() == PASS_M && side * live.pass_offset < 0.0;
        // The stopping buffer behind a browser car can exceed 20 m.
        // Keep the pass committed while accelerating out of that buffer.
        let retain = if !braking_zone && live.pass_offset.abs() == PASS_M {
            if r.bot {
                21.0
            } else {
                scan
            }
        } else {
            14.0
        };
        alongside |= (gap < retain && clearance(0.0) < 2.25)
            || (opposite && gap.min(predicted) < 15.0 && side.abs() < 4.5);
        for (index, lane) in LANES.iter().enumerate() {
            let width = clearance(*lane);
            space[index] = space[index].min(width);
            blocked[index] |= width < 2.25;
        }
        // React to each bot in our path, including a second car braking
        // ahead of the nearest one. Avoid burning through the gap while
        // the driver is still inside the pedal dead band.
        let cutting_in = separation.abs() < 3.7 && projected.abs() < 2.6;
        if r.bot
            && !on_grid
            && gap > 0.0
            && (clearance(lateral) < 2.35 || cutting_in)
            && speed > 3.0
        {
            let safe = (pace.max(0.0).powi(2) + 28.0 * (gap - 9.0).max(0.0)).sqrt();
            target_speed = target_speed.min((safe - 1.5).max(0.0));
        }
        let converging = braking_zone && side.abs() < 4.0 && lateral.abs() < 4.0;
        if gap > 0.0
            && (clearance(lateral) < 2.15 || converging)
            && leader.is_none_or(|(old, _, _)| gap < old)
        {
            leader = Some((gap, pace, r.bot));
        }
    }
    if yield_lane {
        live.pass_offset = 0.0;
    }
    if hold_side && live.pass_offset == 0.0 && !blocked[usize::from(lateral > 0.0)] {
        live.pass_offset = PASS_M * lateral.signum();
        alongside = true;
    }
    // A shallow defensive line is held until turn-in. Never move across
    // a challenger that could reach our bumper during the manoeuvre.
    let defending = live.pass_offset.abs() == DEFENSE_M;
    // Retain an established inside line through braking. Unwind it
    // progressively into the apex, never switch sides in the braking zone.
    let cover = inside.filter(|&(run, sign)| run > 8.5 && sign == live.pass_offset.signum());
    if !alongside && !defending && (bend || leader.is_none()) {
        live.pass_offset = 0.0;
    }
    if defending && (cover.is_none() || leader.is_some()) {
        live.pass_offset = 0.0;
    }
    if pressured
        && safe_to_defend
        && !braking_zone
        && !bend
        && leader.is_none()
        && live.pass_offset == 0.0
    {
        if let Some((distance, sign)) = inside {
            if distance < 40.0 + speed * 3.0 {
                live.pass_offset = sign * DEFENSE_M;
            }
        }
    }
    if let Some((gap, pace, bot)) = leader {
        // On the grid the front row needs room to steer around a stalled
        // pole car. Let bots ahead launch before racing for the same lane.
        let grid_queue = bot && on_grid && live.stuck_ticks < 24;
        // Allow for acceleration, clearing both bumpers and braking before
        // turning in. Avoid starting a side-by-side drag into a tight corner.
        // As the steering unwinds, exploit an exit speed advantage. Reserve
        // the open side before catching a slower car, while still requiring
        // enough straight to clear it and brake for the next turn.
        let exiting = forward.dot(nose) > 0.96
            && speed > 6.0
            && speed < 19.0
            && gap > 8.0
            && gap < 18.0
            && pace > 3.0
            && speed > pace + 0.25;
        // A bot tucked in behind a slower rival may already have matched
        // its speed. Use the available acceleration and straight length
        // to pull out before the next braking zone.
        let matched = bot
            && !on_grid
            && !hold_side
            && speed > 9.0
            && (10.0..=21.0).contains(&gap)
            && (speed - pace).abs() <= 1.5
            && free_pace > pace + 5.0
            && forward.dot(nose) > 0.985;
        let gain = (speed - pace + 4.0).clamp(2.0, 16.0);
        let pass_run = gap + 6.0 + pace.max(0.0) * (gap + 6.0) / gain;
        let room_to_pass = !braking_zone
            && inside.is_none_or(|(distance, _)| distance > pass_run + 8.0 + speed * speed / 24.0);
        if !grid_queue
            && !yield_lane
            && !bend
            && (room_to_pass || pace < 0.5)
            && live.pass_offset == 0.0
            && (target_speed > pace + 1.0 || matched)
            && (exiting
                || matched
                || (!bot && stop_limit.is_finite() && speed + 3.0 >= pace)
                || speed > pace + 0.8
                || live.stuck_ticks > 5
                || (pace < 0.5 && gap < 7.0))
        {
            let preferred = if lateral.abs() > 0.8 && !blocked[usize::from(lateral > 0.0)] {
                // Keep the side already established on corner exit.
                usize::from(lateral > 0.0)
            } else if (space[0] - space[1]).abs() > 0.35 {
                usize::from(space[1] > space[0])
            } else if let Some((_, sign)) = inside {
                usize::from(sign > 0.0)
            } else {
                usize::from(matches!(car.id.as_str(), "bot-2" | "bot-4"))
            };
            for lane in [preferred, 1 - preferred] {
                if !blocked[lane] {
                    live.pass_offset = LANES[lane];
                    break;
                }
            }
        }
        // Keep a braking margin until the chassis, not just the desired
        // line, has cleared the bumper. The rack takes time to wind on.
        let margin = if braking_zone {
            7.5 + speed * 0.22
        } else if bot && speed > 4.0 {
            7.0 + speed * 0.19
        } else if live.pass_offset == 0.0 {
            6.0 + speed * 0.14
        } else {
            5.0
        };
        // At walking speed leave enough motion to steer around a stopped
        // car on the reset grid, only while the selected lane stays free.
        let crawl = if live.pass_offset.abs() == PASS_M
            && !blocked[usize::from(live.pass_offset > 0.0)]
            && gap > 4.45
            && pace.abs() < 0.5
        {
            1.5
        } else {
            0.0
        };
        // Match the lead car's stopping distance if it brakes immediately.
        let braking_limit = (pace.max(0.0).powi(2) + 24.0 * (gap - margin).max(0.0)).sqrt();
        target_speed =
            target_speed.min((pace + (gap - margin) * 0.6).min(braking_limit).max(crawl));
    }
    target_speed = if launch_conflict {
        0.0
    } else {
        target_speed.min(stop_limit)
    };
    // Grid slots extend behind the first route sample. Use the same
    // steering horizon there, so the last row can go around a stalled car.
    if on_grid && live.pass_offset != 0.0 {
        aim = closest.along(
            forward,
            (speed * 0.85).clamp(3.4, 42.0) - closest.dot(forward),
        );
    }
    let line = if live.pass_offset.abs() == DEFENSE_M {
        let run = inside.map_or(0.0, |(run, _)| run);
        live.pass_offset * ((run - 8.5) / 15.0).clamp(0.0, 1.0)
    } else {
        live.pass_offset
    };
    if let Some(turn) = corner.filter(|_| contest && !inside_occupied) {
        // A tighter radius for the attacker also protects an established
        // inside line against a car attempting to round the outside.
        let run = turn.apex.dot(turn.entry);
        let offset = 1.65 * turn.sign;
        // Rotate the offset through turn-in rather than swapping its axis
        // on a single tick. The inside defender leaves a predictable line.
        let mix = ((11.0 - run) / 5.0).clamp(0.0, 1.0);
        aim = aim
            .along(turn.entry.right(), offset * (1.0 - mix))
            .along(turn.exit.right(), offset * mix);
    } else {
        aim = aim.along(right, line);
    }
    let heading = aim.bearing();
    let error = ((heading - car.bearing + 540.0) % 360.0 - 180.0).abs();
    if error > 10.0 {
        target_speed = target_speed.min((250.0 / error).max(4.0));
    }
    (heading, target_speed / 0.44704)
}

#[cfg(test)]
mod corner_tests {
    use super::*;

    #[test]
    fn sweep_yields_to_a_cut_in_but_not_a_parallel_or_departing_car() {
        let north = XY(0.0, 1.0);
        let d = XY(2.6, 6.0);
        assert!(closing_contact(d, XY(-2.2, -5.0), north, north).is_some());
        assert!(closing_contact(d, XY(0.0, -5.0), north, north).is_none());
        assert!(closing_contact(d, XY(2.2, 5.0), north, north).is_none());
        let yawed = XY(-0.5, 0.8660254);
        assert!(closing_contact(XY(2.6, 3.8), XY(0.0, -5.0), north, yawed).is_some());
        assert!(closing_contact(XY(0.0, -6.0), XY(0.0, 8.0), north, north).is_none());
    }

    #[test]
    fn inside_line_requires_clearance_on_entry_and_exit() {
        for sign in [-1.0, 1.0] {
            let turn = Corner {
                apex: XY(0.0, 8.0),
                entry: XY(0.0, 1.0),
                exit: XY(sign, 0.0),
                sign,
            };
            let diagonal = XY(-2.6 * sign, 10.6);
            assert!((turn.outside(diagonal) - 2.6_f64.hypot(2.6)).abs() < 1e-6);
            assert!(turn.open_inside(diagonal, XY(2.0 * sign, 2.0), 8.0));
            // Wide leader, outside challenger, and a car closing the door.
            assert!(turn.open_inside(XY(-4.0 * sign, 6.0), XY(0.0, 5.0), 8.0));
            assert!(turn.open_inside(XY(-4.0 * sign, -2.0), XY(0.0, 7.0), 8.0));
            assert!(!turn.open_inside(XY(-4.0 * sign, 6.0), XY(6.0 * sign, 5.0), 8.0));
            assert!(!turn.open_inside(XY(-1.0 * sign, 6.0), XY(0.0, 5.0), 8.0));
            assert!(!turn.open_inside(XY(-4.0 * sign, 6.0), XY(0.0, -6.0), 8.0));
            let exit = Corner {
                apex: XY(-3.0 * sign, 0.0),
                ..turn
            };
            assert!(exit.open_inside(XY(-2.0 * sign, 4.0), XY(7.0 * sign, 0.0), 8.0));
        }
    }
}
