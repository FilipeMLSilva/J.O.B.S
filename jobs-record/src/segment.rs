//! Segmentation: groups a time-ordered run of events into episodes, and
//! classifies each gap between episodes as `Idle` (unexplained silence) or
//! `Paused` (an explicit `Event::Pause` opened it) -- VISION's record
//! contract read as a spec for B3 (`events -> episodes -> threads`; "pause
//! = marked gap, never an idle day", "Kinks ironed out" #15-19). A `Paused`
//! gap is never merged into "idle" no matter how long or short it lasted;
//! only an *unexplained* gap longer than `idle_threshold_secs` becomes an
//! `Idle` boundary.
//!
//! Segmentation runs on read, not on write: `RecordStore` just appends
//! events in the order they arrive, and `segment` is called against
//! whatever slice of history a caller (the B4 briefing, `record/episodes`)
//! actually wants.

use crate::event::{Event, EventKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GapKind {
    /// No events for longer than the idle threshold, with no pause signal.
    Idle,
    /// An explicit `Pause` event opened this gap. Always marked this way,
    /// regardless of how long the gap lasted -- a quick pause must be just
    /// as visible as a long one, never silently folded back into the
    /// surrounding episode nor confused with ordinary idle time.
    Paused,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gap {
    pub kind: GapKind,
    /// Timestamp (Unix ms) of the last event before the gap.
    pub start: u64,
    /// Timestamp (Unix ms) of the first event after the gap.
    pub end: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Episode {
    pub events: Vec<Event>,
}

impl Episode {
    pub fn start(&self) -> Option<u64> {
        self.events.first().map(|e| e.at)
    }

    pub fn end(&self) -> Option<u64> {
        self.events.last().map(|e| e.at)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Segmentation {
    pub episodes: Vec<Episode>,
    pub gaps: Vec<Gap>,
}

/// Segment `events` into episodes. `idle_threshold_secs` is the gap (in
/// seconds) past which unexplained silence becomes an `Idle` boundary; an
/// explicit `Pause` event always closes the current episode immediately, no
/// threshold needed. `events` need not already be sorted; this function
/// sorts a copy by `at` first.
pub fn segment(events: &[Event], idle_threshold_secs: u64) -> Segmentation {
    let mut sorted: Vec<Event> = events.to_vec();
    sorted.sort_by_key(|e| e.at);

    let mut result = Segmentation::default();
    let mut iter = sorted.into_iter();
    let Some(first) = iter.next() else {
        return result;
    };

    let mut current: Vec<Event> = vec![first];
    let idle_threshold_ms = idle_threshold_secs.saturating_mul(1000);

    for event in iter {
        let (prev_at, prev_is_pause) = {
            let prev = current
                .last()
                .expect("current episode always has at least one event");
            (prev.at, matches!(prev.kind, EventKind::Pause))
        };

        let boundary = if prev_is_pause {
            Some(GapKind::Paused)
        } else if event.at.saturating_sub(prev_at) > idle_threshold_ms {
            Some(GapKind::Idle)
        } else {
            None
        };

        if let Some(kind) = boundary {
            result.episodes.push(Episode {
                events: std::mem::take(&mut current),
            });
            result.gaps.push(Gap {
                kind,
                start: prev_at,
                end: event.at,
            });
        }
        current.push(event);
    }
    result.episodes.push(Episode { events: current });
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::Source;

    #[test]
    fn empty_input_segments_to_nothing() {
        let seg = segment(&[], 60);
        assert!(seg.episodes.is_empty());
        assert!(seg.gaps.is_empty());
    }

    #[test]
    fn a_single_event_is_one_episode_with_no_gaps() {
        let events = vec![Event::new(Source::File, EventKind::FileSave, "a", 0)];
        let seg = segment(&events, 60);
        assert_eq!(seg.episodes.len(), 1);
        assert!(seg.gaps.is_empty());
    }

    #[test]
    fn unsorted_input_is_sorted_before_segmenting() {
        let events = vec![
            Event::new(Source::File, EventKind::FileSave, "b", 2000),
            Event::new(Source::File, EventKind::FileSave, "a", 0),
        ];
        let seg = segment(&events, 60);
        assert_eq!(seg.episodes[0].events[0].summary, "a");
    }
}
