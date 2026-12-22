//! Road contacts in local metres (east, north). Only the room changes velocity.
use super::{offset, slew_bearing, LivePlayer, Player, Room, MAX_SPEED_MPH};
use serde::Deserialize;

#[derive(Clone, Debug, Deserialize)]
pub(super) struct WallContact {
    nx: f64,
    ny: f64,
    lat: f64,
    lon: f64,
}

#[derive(Clone, Copy)]
pub(super) struct Vec2(f64, f64);

impl Vec2 {
    fn dot(self, b: Self) -> f64 {
        self.0 * b.0 + self.1 * b.1
    }
    fn add(self, b: Self, scale: f64) -> Self {
        Self(self.0 + b.0 * scale, self.1 + b.1 * scale)
    }
    fn scaled(self, scale: f64) -> Self {
        Self(self.0 * scale, self.1 * scale)
    }
    fn length(self) -> f64 {
        self.0.hypot(self.1)
    }
    fn right(self) -> Self {
        Self(self.1, -self.0)
    }
    fn bearing(self) -> f64 {
        self.0.atan2(self.1).to_degrees().rem_euclid(360.0)
    }
}

fn delta(car: &Player, lat: f64, lon: f64) -> Vec2 {
    Vec2(
        (lon - car.lon) * car.lat.to_radians().cos() * 111_320.0,
        (lat - car.lat) * 111_320.0,
    )
}

// A reported point only times the collision. Never snap to a client position.
pub(super) fn plane(live: &LivePlayer) -> Option<(Vec2, f64)> {
    let wall = live.input.wall_contact.as_ref()?;
    let normal = Vec2(wall.nx, wall.ny);
    let distance = delta(&live.player, wall.lat, wall.lon);
    if !live.input.wall || !(0.99..=1.01).contains(&normal.length()) || distance.length() > 25.0 {
        return None;
    }
    let n = normal.scaled(1.0 / normal.length());
    Some((n, -distance.dot(n)))
}

pub(super) const HALF_LENGTH: f64 = 2.15;
pub(super) const HALF_WIDTH: f64 = 0.85;

struct Body<'a> {
    car: &'a mut Player,
    nose: Vec2,
    velocity: Vec2,
    wall: Option<(Vec2, f64)>,
    held: bool,
}

impl Body<'_> {
    fn radius(&self, axis: Vec2) -> f64 {
        HALF_LENGTH * self.nose.dot(axis).abs() + HALF_WIDTH * self.nose.right().dot(axis).abs()
    }

    fn move_by(&mut self, shift: Vec2) {
        if self.held {
            return;
        }
        if let Some((n, gap)) = &mut self.wall {
            *gap += n.dot(shift);
        }
        (self.car.lat, self.car.lon) =
            offset(self.car.lat, self.car.lon, shift.length(), shift.bearing());
    }

    fn advance(&mut self, dt: f64) {
        if let Some((n, gap)) = self.wall {
            let impact = -self.velocity.dot(n);
            if impact > 0.0 && gap <= impact * dt {
                let before = gap.max(0.0) / impact;
                self.move_by(self.velocity.scaled(before));
                // Same tangent friction and rebound thresholds as wall-response.ts.
                let keep = 1.0 - 0.3 * impact / self.velocity.length();
                let bounce = if impact >= 2.5 { 0.18 * impact } else { 0.0 };
                self.velocity = self.velocity.add(n, impact).scaled(keep).add(n, bounce);
                if self.car.speed_mph > 0.0 && self.car.altitude <= 0.0 {
                    let tangent = n.right();
                    let target = tangent.scaled(if self.nose.dot(tangent) > 0.0 {
                        1.0
                    } else {
                        -1.0
                    });
                    let turn = 160.0 * (impact / 4.0).min(1.0) * super::TICK_MS as f64 / 1000.0;
                    self.car.bearing = slew_bearing(self.car.bearing, target.bearing(), turn);
                    self.nose = nose(self.car.bearing);
                }
                self.move_by(self.velocity.scaled(dt - before));
                return;
            }
        }
        self.move_by(self.velocity.scaled(dt));
    }
}

fn nose(bearing: f64) -> Vec2 {
    let (s, c) = bearing.to_radians().sin_cos();
    Vec2(s, c)
}

// Separating axes of two oriented car footprints. The shallowest overlap
// supplies the contact direction, including for glancing side impacts.
fn contact(a: &Body, b: &Body) -> Option<(Vec2, f64)> {
    let d = delta(a.car, b.car.lat, b.car.lon);
    if d.dot(d) > 22.0 || (a.car.altitude - b.car.altitude).abs() > 1.5 {
        return None;
    }
    let mut best = (a.nose, f64::INFINITY);
    for axis in [a.nose, a.nose.right(), b.nose, b.nose.right()] {
        let projection = d.dot(axis);
        let overlap = a.radius(axis) + b.radius(axis) - projection.abs();
        if overlap <= 0.0 {
            return None;
        }
        if overlap < best.1 {
            best = (axis.scaled(projection.signum()), overlap);
        }
    }
    Some(best)
}

fn resolve<'a>(a: &mut Body<'a>, b: &mut Body<'a>) {
    let Some((n, overlap)) = contact(a, b) else {
        return;
    };
    let relative = a.velocity.add(b.velocity, -1.0);
    let closing = relative.dot(n);
    // Correct penetration independently of the impact. A car pinned against
    // a wall cannot take its half of the displacement.
    let clearance = |body: &Body, direction: Vec2| {
        if body.held { return 0.0; }
        if let Some((normal, gap)) = body.wall {
            let inward = -direction.dot(normal);
            if inward > 0.0 { return (gap.max(0.0) / inward).min(overlap); }
        }
        overlap
    };
    let left = clearance(a, n.scaled(-1.0));
    let right = clearance(b, n);
    let shift = (overlap * 0.5).max(overlap - right).min(left);
    a.move_by(n.scaled(-shift));
    b.move_by(n.scaled((overlap - shift).min(right)));
    if closing <= 0.0 {
        return;
    }
    let share = if a.held || b.held { 1.0 } else { 0.5 };
    let rebound = 0.22 * ((closing - 2.5) / 6.0).clamp(0.0, 1.0);
    let friction = relative.dot(n.right()).clamp(-0.2 * closing, 0.2 * closing);
    let impulse = n
        .scaled((1.0 + rebound) * closing)
        .add(n.right(), friction)
        .scaled(share);
    if !a.held {
        a.velocity = a.velocity.add(impulse, -1.0);
    }
    if !b.held {
        b.velocity = b.velocity.add(impulse, 1.0);
    }
    // A hit away from the centre rotates the chassis. Keep world velocity
    // unchanged here: the tyre model resolves the resulting slip next tick.
    let d = delta(a.car, b.car.lat, b.car.lon);
    for body in [a, b] {
        if !body.held && closing > 2.5 {
            let forward = (d.dot(body.nose) * 0.5).clamp(-HALF_LENGTH, HALF_LENGTH);
            let side = (d.dot(body.nose.right()) * 0.5).clamp(-HALF_WIDTH, HALF_WIDTH);
            let lever = side * n.dot(body.nose) - forward * n.dot(body.nose.right());
            let yaw = (lever * (closing - 2.5) * 0.22).clamp(-7.0, 7.0);
            body.car.bearing = (body.car.bearing + yaw).rem_euclid(360.0);
            body.nose = nose(body.car.bearing);
        }
        body.car.impact_mps = Some(closing.max(body.car.impact_mps.unwrap_or(0.0)));
    }
}

pub(super) fn advance(room: &mut Room, dt: f64) {
    let mut bodies: Vec<_> = room
        .players
        .values_mut()
        .filter(|p| p.player.mode == "drive" && p.player.connected && p.player.health > 0)
        .map(|live| {
            let wall = plane(live);
            let nose = nose(live.player.bearing);
            let velocity = nose
                .scaled(live.player.speed_mph * 0.44704)
                .add(nose.right(), live.player.lateral_mps);
            Body {
                car: &mut live.player,
                nose,
                velocity,
                wall,
                held: live.input.wall && wall.is_none(),
            }
        })
        .collect();
    bodies.sort_by(|a, b| a.car.id.cmp(&b.car.id));
    // Players share a spawn. Let overlapping starters separate under their
    // own power before enabling that pair, without disabling other contacts.
    let mut pairs = Vec::new();
    for i in 0..bodies.len() {
        for j in i + 1..bodies.len() {
            let a = &bodies[i];
            let b = &bodies[j];
            let d = delta(a.car, b.car.lat, b.car.lon);
            if d.dot(d) < 144.0 && (room.race.is_some() ||
                !contact(a, b).is_some_and(|(_, depth)| depth > 0.95)) {
                pairs.push((i, j));
            }
        }
    }
    // At 120 mph each car moves under 45 cm per substep.
    for _ in 0..6 {
        for body in &mut bodies {
            body.advance(dt / 6.0);
        }
        for &(i, j) in &pairs {
            let (left, right) = bodies.split_at_mut(j);
            resolve(&mut left[i], &mut right[0]);
        }
    }
    for body in bodies {
        let original = nose(body.car.bearing)
            .scaled(body.car.speed_mph * 0.44704)
            .add(body.nose.right(), body.car.lateral_mps);
        if original.0 == body.velocity.0 && original.1 == body.velocity.1 {
            continue;
        }
        let speed = body.velocity.length();
        let v = body
            .velocity
            .scaled((MAX_SPEED_MPH * 0.44704 / speed).min(1.0));
        body.car.speed_mph = v.dot(body.nose) / 0.44704;
        body.car.lateral_mps = v.dot(body.nose.right());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiplayer::{enter, Join};

    fn seat(room: &mut Room, north: f64, bearing: f64, speed: f64) -> String {
        let id = enter(
            room,
            Join {
                name: "Contact".into(),
                resume_token: None,
                route: vec![],
                mode: None,
            },
        )
        .unwrap();
        let car = &mut room.players.get_mut(&id).unwrap().player;
        car.lat = north / 111_320.0;
        car.bearing = bearing;
        car.speed_mph = speed;
        id
    }

    #[test]
    fn separating_cars_clear_overlap_without_another_impact() {
        let mut room = Room::default();
        let a = seat(&mut room, 0.0, 0.0, 0.0);
        let b = seat(&mut room, 4.0, 0.0, 1.0);
        advance(&mut room, 0.05);
        let rear = &room.players[&a].player;
        let front = &room.players[&b].player;
        assert!(delta(rear, front.lat, front.lon).length() >= 4.29);
        assert!(rear.impact_mps.is_none() && front.impact_mps.is_none());
    }

    #[test]
    fn glancing_contact_yaws_the_cars_and_dissipates_energy() {
        let mut room = Room::default();
        let a = seat(&mut room, 0.0, 0.0, 60.0);
        let b = seat(&mut room, 4.6, 0.0, 20.0);
        room.players.get_mut(&b).unwrap().player.lon = 1.0/111320.0;
        advance(&mut room, 0.05);
        let mut energy = 0.0;
        for id in [a,b] {
            let car = &room.players[&id].player;
            assert!(car.impact_mps.unwrap() > 15.0);
            assert!(car.lateral_mps.abs() > 0.01);
            energy += (car.speed_mph*0.44704).powi(2)+car.lateral_mps.powi(2);
        }
        assert!(energy < (60.0_f64*0.44704).powi(2)+(20.0_f64*0.44704).powi(2));
    }

    #[test]
    fn high_speed_head_on_does_not_tunnel_or_add_energy() {
        let mut room = Room::default();
        let a = seat(&mut room, 0.0, 0.0, 120.0);
        let b = seat(&mut room, 6.0, 180.0, 120.0);
        advance(&mut room, 0.05);
        for id in [&a, &b] {
            let car = &room.players[id].player;
            assert!((car.speed_mph + 26.4).abs() < 1e-6);
            assert!(car.impact_mps.unwrap() > 100.0);
        }
        assert!(room.players[&a].player.lat < room.players[&b].player.lat);
    }

    #[test]
    fn jumping_over_a_car_and_leaving_a_shared_spawn_are_clear() {
        for distance in [0.0, 5.0] {
            let mut room = Room::default();
            let a = seat(&mut room, 0.0, 0.0, 80.0);
            let b = seat(&mut room, distance, 0.0, 0.0);
            if distance > 0.0 {
                room.players.get_mut(&a).unwrap().player.altitude = 3.0;
            }
            advance(&mut room, 0.05);
            assert_eq!(room.players[&a].player.speed_mph, 80.0);
            assert_eq!(room.players[&b].player.speed_mph, 0.0);
        }
    }

    #[test]
    fn wall_contact_is_timed_and_ignores_departing_velocity() {
        let mut room = Room::default();
        let id = seat(&mut room, 0.0, 0.0, 60.0);
        let input = &mut room.players.get_mut(&id).unwrap().input;
        input.wall = true;
        input.wall_contact = Some(WallContact {
            nx: 0.0,
            ny: -1.0,
            lat: 2.0 / 111_320.0,
            lon: 0.0,
        });
        advance(&mut room, 0.05);
        assert_eq!(room.players[&id].player.speed_mph, 60.0);
        advance(&mut room, 0.05);
        let first = &room.players[&id].player;
        let lat = first.lat;
        assert!(lat * 111_320.0 < 2.0 && first.speed_mph < 0.0);
        advance(&mut room, 0.05);
        assert!(room.players[&id].player.lat < lat);
    }
}
