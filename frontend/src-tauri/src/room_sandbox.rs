//! Authoritative street and race props. Vehicles stay under road_contacts control.
//! The room advances dynamic bodies at 60 Hz and publishes absolute poses.
use super::{offset, route_metres, route_point_at, Point, Room, Serialize};
use rapier3d::prelude::*;

#[derive(Clone, Debug, Serialize)]
pub(super) struct Pose(u8, i32, i32, i32, i16, i16, i16, i16, u64, u8);

struct Prop {
    body: RigidBodyHandle,
    kind: u8,
    hit: u64,
    strength: u8,
}

// Stable wire indices match SANDBOX_KINDS. Half extents, mass, restitution.
const SHAPES: [(f32, f32, f32, f32, f32); 4] = [
    (0.23, 0.36, 0.23, 2.4, 0.32),
    (0.30, 0.455, 0.30, 16., 0.22),
    (0.33, 0.33, 0.33, 20., 0.12),
    (0.60, 0.43, 0.17, 38., 0.14),
];

pub(super) struct Obstacle {
    pub lat: f64,
    pub lon: f64,
    pub east: f64,
    pub north: f64,
    pub height: f64,
    pub up: f64,
    pub radius: f64,
}

pub(super) struct Sandbox {
    origin: (f64, f64),
    props: Vec<Prop>,
    pub(super) hits: Vec<(String, usize)>,
    bodies: RigidBodySet,
    colliders: ColliderSet,
    pipeline: PhysicsPipeline,
    islands: IslandManager,
    broad: BroadPhaseMultiSap,
    narrow: NarrowPhase,
    joints: ImpulseJointSet,
    links: MultibodyJointSet,
    ccd: CCDSolver,
    cars: std::collections::HashMap<String, RigidBodyHandle>,
}

impl std::fmt::Debug for Sandbox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Sandbox")
            .field("props", &self.props.len())
            .finish()
    }
}

impl Sandbox {
    fn local(&self, lat: f64, lon: f64) -> (f32, f32) {
        (
            ((lon - self.origin.1) * 111320. * self.origin.0.to_radians().cos()) as f32,
            ((lat - self.origin.0) * 111320.) as f32,
        )
    }
    pub(super) fn new(route: &[Point]) -> Self {
        Self::layout(route, false)
    }

    pub(super) fn race(route: &[Point]) -> Option<Self> {
        (route.len() >= 2).then(|| Self::layout(route, true))
    }

    fn layout(route: &[Point], racing: bool) -> Self {
        let mut world = Self {
            origin: (route[0].lat, route[0].lon),
            props: vec![],
            hits: vec![],
            bodies: RigidBodySet::new(),
            colliders: ColliderSet::new(),
            pipeline: PhysicsPipeline::new(),
            islands: IslandManager::new(),
            broad: BroadPhaseMultiSap::new(),
            narrow: NarrowPhase::new(),
            joints: ImpulseJointSet::new(),
            links: MultibodyJointSet::new(),
            ccd: CCDSolver::new(),
            cars: Default::default(),
        };
        world.colliders.insert(
            ColliderBuilder::halfspace(Vector::y_axis())
                .friction(0.8)
                .build(),
        );
        let length = route_metres(route);
        // Keep the same formations and spacing as sandbox-model.ts, between spawn slots.
        for station in 1..=24 {
            // Keep the grid and finish free. Race stations leave one full
            // side open and never straddle a sharp bend.
            let distance = if racing {
                140. * station as f64
            } else {
                14. + 28. * (station - 1) as f64
            };
            if distance > length || world.props.len() >= 72 {
                break;
            }
            let (lat, lon, heading) = route_point_at(route, distance);
            if racing {
                if distance + 45. > length {
                    break;
                }
                if [-40., -20., 20., 40.].iter().any(|delta| {
                    let other = route_point_at(route, distance + delta).2;
                    (other - heading).to_radians().cos() < 0.95
                }) {
                    continue;
                }
            }
            let mut put = |kind: u8, along: f64, side: f64, lift: f32| {
                if world.props.len() >= 72 {
                    return;
                }
                let (lat, lon) = offset(lat, lon, along, heading);
                let (lat, lon) = offset(lat, lon, side, heading + 90.);
                let (x, z) = world.local(lat, lon);
                let (w, h, d, mass, bounce) = SHAPES[kind as usize];
                let body = world.bodies.insert(
                    RigidBodyBuilder::dynamic()
                        .translation(vector![x, h + lift, z])
                        .rotation(vector![0., heading.to_radians() as f32, 0.])
                        .linear_damping(0.12)
                        .angular_damping(0.35)
                        .ccd_enabled(true)
                        .sleeping(true)
                        .build(),
                );
                let collider = if kind == 1 {
                    ColliderBuilder::cylinder(h, w)
                } else {
                    ColliderBuilder::cuboid(w, h, d)
                };
                world.colliders.insert_with_parent(
                    collider
                        .mass(mass)
                        .friction(0.65)
                        .restitution(bounce)
                        .build(),
                    body,
                    &mut world.bodies,
                );
                world.props.push(Prop {
                    body,
                    kind,
                    hit: 0,
                    strength: 0,
                });
            };
            if racing {
                let side = if station % 2 == 0 { -1. } else { 1. };
                put(0, -3., side * 1.65, 0.);
                put(1 + ((station - 1) % 3) as u8, 0., side * 1.05, 0.);
                put(0, 2., side * 2.5, 0.);
                continue;
            }
            match station % 6 {
                0 => {
                    put(0, -2.6, -1.4, 0.);
                    put(0, 0., 0.1, 0.);
                    put(0, 2.6, 1.4, 0.);
                }
                1 => {
                    put(1, 0., -1.1, 0.);
                    put(1, 0., 1.1, 0.);
                    put(1, 1.1, 0., 0.);
                }
                2 => {
                    put(2, 0., -0.36, 0.);
                    put(2, 0., 0.36, 0.);
                    put(2, 0.02, -0.36, 0.66);
                }
                3 => {
                    put(3, 0., 0., 0.);
                    put(0, 1.5, -1.7, 0.);
                    put(0, 1.5, 1.7, 0.);
                }
                4 => {
                    for row in 0..3 {
                        for pin in 0..=row {
                            put(
                                1,
                                row as f64 * 0.95,
                                (pin as f64 - row as f64 / 2.) * 0.9,
                                0.,
                            );
                        }
                    }
                }
                _ => {
                    for i in -2..=2 {
                        put(2, 0., i as f64 * 0.68, 0.);
                        if i < 2 {
                            put(2, 0., (i as f64 + 0.5) * 0.68, 0.66);
                        }
                    }
                }
            }
        }
        world
    }

    // Millimetres and signed quaternion components scaled by 10,000.
    pub(super) fn poses(&self) -> Vec<Pose> {
        self.props
            .iter()
            .map(|p| {
                let b = &self.bodies[p.body];
                let v = b.translation();
                let q = b.rotation().quaternion();
                let mm = |x: f32| (x * 1000.).round() as i32;
                let unit = |x: f32| (x * 10000.).round() as i16;
                Pose(
                    p.kind,
                    mm(v.x),
                    mm(v.y),
                    mm(v.z),
                    unit(q.i),
                    unit(q.j),
                    unit(q.k),
                    unit(q.w),
                    p.hit,
                    p.strength,
                )
            })
            .collect()
    }

    pub(super) fn obstacles(&self) -> Vec<Obstacle> {
        let mx = 111320. * self.origin.0.to_radians().cos();
        self.props
            .iter()
            .map(|p| {
                let b = &self.bodies[p.body];
                let pos = b.translation();
                let v = b.linvel();
                let (w, h, d, _, _) = SHAPES[p.kind as usize];
                Obstacle {
                    lat: self.origin.0 + pos.z as f64 / 111320.,
                    lon: self.origin.1 + pos.x as f64 / mx,
                    east: v.x as f64,
                    north: v.z as f64,
                    up: v.y as f64,
                    height: pos.y as f64,
                    radius: (w * w + h * h + d * d).sqrt() as f64,
                }
            })
            .collect()
    }

    fn advance(&mut self, room: &mut Room) {
        self.hits.clear();
        let eligible = |id: &String| {
            room.players.get(id).is_some_and(|l| {
                l.player.connected && l.player.mode == "drive" && l.player.health > 0
            })
        };
        self.cars.retain(|id, h| {
            if eligible(id) {
                return true;
            }
            self.bodies.remove(
                *h,
                &mut self.islands,
                &mut self.colliders,
                &mut self.joints,
                &mut self.links,
                true,
            );
            false
        });
        let mut tracks = vec![];
        for (id, l) in &room.players {
            if !eligible(id) {
                continue;
            }
            let car = &l.player;
            let (x, z) = self.local(car.lat, car.lon);
            let end = Isometry::new(
                vector![x, 0.69 + car.altitude as f32, z],
                vector![0., car.bearing.to_radians() as f32, 0.],
            );
            let handle = *self.cars.entry(id.clone()).or_insert_with(|| {
                let h = self.bodies.insert(
                    RigidBodyBuilder::kinematic_position_based()
                        .position(end)
                        .build(),
                );
                self.colliders.insert_with_parent(
                    ColliderBuilder::round_cuboid(0.8, 0.48, 2.1, 0.1).build(),
                    h,
                    &mut self.bodies,
                );
                h
            });
            let car_body = &mut self.bodies[handle];
            // Respawns and reconnects must not sweep through the whole street.
            if (car_body.translation() - end.translation.vector).norm_squared() > 25. {
                car_body.set_position(end, true);
            }
            tracks.push((id.clone(), handle, *car_body.position(), end, 0.0_f32));
        }
        if tracks.is_empty() && self.props.iter().all(|p| self.bodies[p.body].is_sleeping()) {
            return;
        }
        for sub in 1..=3 {
            for (_, h, start, end, _) in &tracks {
                self.bodies[*h].set_next_kinematic_position(start.lerp_slerp(end, sub as f32 / 3.));
            }
            self.pipeline.step(
                &vector![0., -9.82, 0.],
                &IntegrationParameters::default(),
                &mut self.islands,
                &mut self.broad,
                &mut self.narrow,
                &mut self.bodies,
                &mut self.colliders,
                &mut self.joints,
                &mut self.links,
                &mut self.ccd,
                None,
                &(),
                &(),
            );
            for (driver, h, _, _, loss) in &mut tracks {
                let car = self.bodies[*h].colliders()[0];
                for pair in self.narrow.contact_pairs_with(car) {
                    let impulse = pair.total_impulse_magnitude();
                    if impulse < 1.0 {
                        continue;
                    }
                    let other = if pair.collider1 == car {
                        pair.collider2
                    } else {
                        pair.collider1
                    };
                    let Some((index, prop)) = self
                        .props
                        .iter_mut()
                        .enumerate()
                        .find(|(_, p)| Some(p.body) == self.colliders[other].parent())
                    else {
                        continue;
                    };
                    *loss += impulse;
                    let speed = impulse / SHAPES[prop.kind as usize].3;
                    if speed > 0.6 && (prop.hit == 0 || room.tick >= prop.hit + 5) {
                        self.hits.push((driver.clone(), index));
                        prop.hit = room.tick;
                        prop.strength = (speed / 0.44704).round() as u8;
                    }
                }
            }
        }
        // Feed back the impulse only once, without changing the road solver's
        // steering or reporting lightweight props as vehicle crashes.
        for (id, _, _, _, impulse) in tracks {
            if impulse > 0. {
                let speed = &mut room.players.get_mut(&id).unwrap().player.speed_mph;
                *speed = speed.signum()
                    * (speed.abs() - (impulse as f64 / 1500. / 0.44704).min(4.)).max(0.);
            }
        }
    }
}

pub(super) fn step(room: &mut Room) {
    if room.players.is_empty() {
        room.sandbox = None;
        return;
    }
    if let Some(mut world) = room.sandbox.take() {
        world.advance(room);
        room.sandbox = Some(world);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::multiplayer::{enter, snapshot, start_race, step_room, Join};
    use std::time::Instant;

    fn join(room: &mut Room, route: Vec<Point>) -> String {
        enter(
            room,
            Join {
                name: "Driver".into(),
                resume_token: None,
                route,
                mode: None,
            },
        )
        .unwrap()
    }

    #[test]
    fn a_racing_bot_clears_a_station_and_returns_to_its_line() {
        let mut room = Room::default();
        let spectator = join(
            &mut room,
            vec![
                Point {
                    lat: 33.4,
                    lon: -112.,
                },
                Point {
                    lat: 33.41,
                    lon: -112.,
                },
            ],
        );
        start_race(&mut room, 1, Instant::now());
        room.players.retain(|id, l| !l.bot || id == "bot-1");
        room.players.get_mut(&spectator).unwrap().player.lon += 0.001;
        let mut cleared = false;
        for _ in 0..350 {
            step_room(&mut room);
            let driver = &room.players["bot-1"].player;
            let (x, z) = room.sandbox.as_ref().unwrap().local(driver.lat, driver.lon);
            assert!(
                room.sandbox.as_ref().unwrap().hits.is_empty(),
                "prop hit at {x}, {z}"
            );
            if (138.0..143.0).contains(&z) {
                assert!(x < -0.6);
                cleared = true;
            }
            if z > 185. && z < 188. {
                assert!(x.abs() < 1.4);
            }
            if z > 285. {
                assert!(cleared && x > 0.6);
                return;
            }
        }
        panic!("bot did not get past both stations");
    }

    #[test]
    fn returning_after_the_last_racer_leaves_rebuilds_the_course() {
        let mut room = Room::default();
        let id = join(
            &mut room,
            vec![
                Point {
                    lat: 33.4,
                    lon: -112.,
                },
                Point {
                    lat: 33.41,
                    lon: -112.,
                },
            ],
        );
        start_race(&mut room, 1, Instant::now());
        let token = room.players[&id].resume_token.clone();
        super::super::leave_locked(&mut room, &id);
        assert!(room.sandbox.is_none());
        let resumed = enter(
            &mut room,
            Join {
                name: "Driver".into(),
                resume_token: Some(token),
                route: vec![],
                mode: Some("race".into()),
            },
        );
        assert_eq!(resumed, Some(id));
        assert!(room.race.is_some());
        assert!(!snapshot(&room).sandbox.is_empty());
    }

    #[test]
    fn shared_props_survive_a_join_and_leave_the_race_grid_clear() {
        let mut room = Room::default();
        let driver = join(
            &mut room,
            vec![
                Point {
                    lat: 33.4,
                    lon: -112.,
                },
                Point {
                    lat: 33.41,
                    lon: -112.,
                },
            ],
        );
        assert_eq!(snapshot(&room).sandbox.len(), 72);
        room.players.get_mut(&driver).unwrap().input.throttle = true;
        for _ in 0..50 {
            step_room(&mut room);
        }
        let displaced = snapshot(&room).sandbox;
        assert!(displaced[..3]
            .iter()
            .any(|p| p.8 > 0 && p.9 > 0 && p.3 > 16000));
        join(&mut room, vec![]);
        assert_eq!(
            serde_json::to_string(&displaced).unwrap(),
            serde_json::to_string(&snapshot(&room).sandbox).unwrap()
        );
        start_race(&mut room, 1, Instant::now());
        let grid = snapshot(&room).sandbox;
        assert!(!grid.is_empty());
        assert!(grid.iter().all(|p| p.3 > 100000 && p.8 == 0));
        start_race(&mut room, 2, Instant::now());
        assert_eq!(
            serde_json::to_string(&grid).unwrap(),
            serde_json::to_string(&snapshot(&room).sandbox).unwrap()
        );
    }
}
