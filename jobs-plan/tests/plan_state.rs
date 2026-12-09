//! C3 plan-state property tests. A hand-rolled xorshift generator drives
//! thousands of random operation sequences over a small id pool; each named
//! test checks one rule from the jobs-plan crate docs after every step.

use jobs_plan::{Edit, NewMilestone, Plan, State};

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

const IDS: [&str; 6] = ["m0", "m1", "m2", "m3", "m4", "m5"];

#[derive(Debug, Clone)]
enum Op {
    Add(usize, Vec<usize>, String),
    Edit(usize, Option<Vec<usize>>, String),
    Remove(usize, String),
    Start(usize, String),
    Pass(usize, String),
    Reopen(usize, String),
}

fn reason(r: &mut Rng) -> String {
    // One in six reasons is blank, to exercise the rejection path.
    if r.below(6) == 0 {
        if r.below(2) == 0 {
            String::new()
        } else {
            "  ".into()
        }
    } else {
        format!("because {}", r.below(100))
    }
}

fn deps(r: &mut Rng) -> Vec<usize> {
    (0..r.below(3)).map(|_| r.below(IDS.len())).collect()
}

/// Mostly a link to the previous milestone, so chains (and so cascades) form.
fn chain_deps(r: &mut Rng, i: usize) -> Vec<usize> {
    if i > 0 && r.below(10) < 7 {
        vec![i - 1]
    } else {
        deps(r)
    }
}

fn gen_op(r: &mut Rng) -> Op {
    let i = r.below(IDS.len());
    match r.below(10) {
        0 | 1 => Op::Add(i, chain_deps(r, i), reason(r)),
        2 | 3 => Op::Edit(
            i,
            if r.below(2) == 0 { Some(deps(r)) } else { None },
            reason(r),
        ),
        4 => Op::Remove(i, reason(r)),
        5 | 6 => Op::Start(i, reason(r)),
        7 | 8 => Op::Pass(i, reason(r)),
        _ => Op::Reopen(i, reason(r)),
    }
}

fn ids(v: &[usize]) -> Vec<String> {
    v.iter().map(|i| IDS[*i].to_string()).collect()
}

/// Apply one op; returns whether it was accepted.
fn apply(p: &mut Plan, op: &Op) -> bool {
    match op {
        Op::Add(i, d, why) => p
            .add(
                NewMilestone {
                    id: IDS[*i].into(),
                    name: format!("name {i}"),
                    breakpoint: format!("bp {i}"),
                    repo: None,
                    deps: ids(d),
                },
                why,
            )
            .is_ok(),
        Op::Edit(i, d, why) => p
            .edit(
                IDS[*i],
                Edit {
                    name: Some(format!("renamed {}", p.version)),
                    breakpoint: Some(format!("bp v{}", p.version)),
                    deps: d.as_ref().map(|d| ids(d)),
                },
                why,
            )
            .is_ok(),
        Op::Remove(i, why) => p.remove(IDS[*i], why).is_ok(),
        Op::Start(i, why) => p.start(IDS[*i], why).is_ok(),
        Op::Pass(i, why) => p.pass(IDS[*i], why).is_ok(),
        Op::Reopen(i, why) => p.reopen(IDS[*i], why).is_ok(),
    }
}

fn fresh() -> Plan {
    Plan::create(
        vec![NewMilestone {
            id: "m0".into(),
            name: "root".into(),
            breakpoint: "bp".into(),
            repo: None,
            deps: vec![],
        }],
        "seed",
    )
    .unwrap()
}

/// Run `runs` sequences of `len` ops, calling `check(before, op, accepted, after)`.
fn drive(seed: u64, runs: usize, len: usize, mut check: impl FnMut(&Plan, &Op, bool, &Plan)) {
    let mut rng = Rng(seed);
    for _ in 0..runs {
        let mut plan = fresh();
        for _ in 0..len {
            let op = gen_op(&mut rng);
            let before = plan.clone();
            let ok = apply(&mut plan, &op);
            check(&before, &op, ok, &plan);
        }
    }
}

fn reason_of(op: &Op) -> &str {
    match op {
        Op::Add(_, _, r)
        | Op::Edit(_, _, r)
        | Op::Remove(_, r)
        | Op::Start(_, r)
        | Op::Pass(_, r)
        | Op::Reopen(_, r) => r,
    }
}

#[test]
fn every_change_is_a_version_with_a_reason() {
    let mut accepted = 0;
    drive(1, 400, 60, |before, op, ok, after| {
        if ok {
            accepted += 1;
            assert_eq!(after.version, before.version + 1, "{op:?}");
            assert_eq!(after.history.len(), before.history.len() + 1);
            assert_eq!(after.history.last().unwrap().reason, reason_of(op).trim());
            assert!(!after.history.last().unwrap().reason.is_empty());
        } else {
            assert_eq!(
                after, before,
                "a rejected change must not touch the plan: {op:?}"
            );
        }
        if reason_of(op).trim().is_empty() {
            assert!(!ok, "blank reason accepted: {op:?}");
        }
        assert_eq!(after.invariant_violation(), None);
    });
    assert!(
        accepted > 1000,
        "generator should reach many accepted changes"
    );
}

#[test]
fn unstarted_milestones_change_freely() {
    let mut edits = 0;
    drive(2, 400, 60, |before, op, ok, _| {
        if let Op::Edit(i, None, why) = op {
            if let Some(m) = before.get(IDS[*i]) {
                if m.state == State::Unstarted && !why.trim().is_empty() {
                    assert!(ok, "an unstarted milestone must accept a rename: {op:?}");
                    edits += 1;
                }
            }
        }
        if let Op::Remove(i, why) = op {
            if let Some(m) = before.get(IDS[*i]) {
                let has_dependents = before
                    .milestones
                    .iter()
                    .any(|x| x.deps.iter().any(|d| d == &m.id));
                if m.state == State::Unstarted && !has_dependents && !why.trim().is_empty() {
                    assert!(ok, "an unstarted leaf must be removable: {op:?}");
                }
            }
        }
    });
    assert!(edits > 200);
}

#[test]
fn started_and_passed_milestones_are_frozen_until_reopened() {
    let mut frozen_hits = 0;
    drive(3, 400, 60, |before, op, ok, after| {
        for m in &before.milestones {
            if m.state == State::Unstarted {
                continue;
            }
            let now = after.get(&m.id);
            let reopened = matches!(op, Op::Reopen(i, _) if IDS[*i] == m.id) && ok;
            if reopened {
                continue;
            }
            // Not reopened: if it still exists its content is identical.
            let now = now.expect("a started milestone is never removed");
            assert_eq!(
                (&now.name, &now.breakpoint, &now.deps),
                (&m.name, &m.breakpoint, &m.deps),
                "content of {} changed without reopen ({op:?})",
                m.id
            );
            if let Op::Edit(i, _, _) | Op::Remove(i, _) = op {
                if IDS[*i] == m.id {
                    assert!(!ok, "edit/remove of a {:?} milestone accepted", m.state);
                    frozen_hits += 1;
                }
            }
        }
    });
    assert!(frozen_hits > 50);
}

#[test]
fn reopen_marks_dependents_for_rerun() {
    let mut reopens = 0;
    let mut marked_total = 0;
    drive(4, 4000, 60, |before, op, ok, after| {
        let Op::Reopen(i, _) = op else { return };
        if !ok {
            return;
        }
        reopens += 1;
        let id = IDS[*i];
        assert_eq!(after.get(id).unwrap().state, State::Unstarted);
        let dependents = before.transitive_dependents(id);
        for m in &before.milestones {
            if m.id == id {
                continue;
            }
            let now = after.get(&m.id).unwrap().state;
            if dependents.contains(&m.id) && matches!(m.state, State::InProgress | State::Passed) {
                assert_eq!(now, State::NeedsRerun, "{} should re-run", m.id);
                marked_total += 1;
            } else {
                assert_eq!(now, m.state, "{} must not change state", m.id);
            }
        }
    });
    assert!(
        reopens > 50 && marked_total > 20,
        "{reopens} {marked_total}"
    );
}

#[test]
fn passed_implies_dependencies_passed() {
    drive(5, 600, 80, |_, _, _, after| {
        for m in &after.milestones {
            if matches!(m.state, State::InProgress | State::Passed) {
                for d in &m.deps {
                    assert_eq!(
                        after.get(d).unwrap().state,
                        State::Passed,
                        "{} on {d}",
                        m.id
                    );
                }
            }
        }
    });
}

#[test]
fn plan_stays_acyclic() {
    drive(6, 600, 80, |_, _, _, after| {
        for m in &after.milestones {
            assert!(
                !after.transitive_dependents(&m.id).contains(&m.id),
                "cycle through {}",
                m.id
            );
        }
        assert_eq!(after.invariant_violation(), None);
    });
}

#[test]
fn plan_round_trips_through_json() {
    drive(7, 100, 40, |_, _, _, after| {
        let back = Plan::from_json(&after.to_json()).unwrap();
        assert_eq!(&back, after);
    });
}
