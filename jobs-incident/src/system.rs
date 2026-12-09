//! Which J.O.B.S component an incident report is about. Named against the
//! same slugs `the design notes`'s B7 milestone uses: "jobs-pipeline/dev,
//! jobs-pipeline/po, jobs-core sidecar, bridge, wizard, etc."

use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemComponent {
    /// Dev mode's ticket -> PR stage machine (`jobs-pipeline`'s `dev`
    /// module).
    JobsPipelineDev,
    /// PO mode's story pipeline (`jobs-pipeline`'s `po` module).
    JobsPipelinePo,
    /// The Rust sidecar process itself (`jobs-core serve`), as opposed to
    /// one specific pipeline run inside it.
    JobsCoreSidecar,
    /// The stdio JSON-RPC transport between the extension and the sidecar
    /// (`jobs-bridge`).
    Bridge,
    /// The setup wizard (`extension/src/wizard`).
    Wizard,
    /// Anything not named above, carrying its own slug verbatim — kept
    /// open rather than forcing every future caller to wait on this crate
    /// growing a new variant.
    Other(String),
}

impl SystemComponent {
    /// The human-readable form used in the report body, matching the exact
    /// wording the build plan itself uses.
    pub fn label(&self) -> String {
        match self {
            SystemComponent::JobsPipelineDev => "jobs-pipeline/dev".to_string(),
            SystemComponent::JobsPipelinePo => "jobs-pipeline/po".to_string(),
            SystemComponent::JobsCoreSidecar => "jobs-core sidecar".to_string(),
            SystemComponent::Bridge => "bridge".to_string(),
            SystemComponent::Wizard => "wizard".to_string(),
            SystemComponent::Other(s) => s.clone(),
        }
    }

    /// A filename-safe slug (lowercase, `[a-z0-9-]` only) — see
    /// `filename::report_filename`.
    pub fn slug(&self) -> String {
        match self {
            SystemComponent::JobsPipelineDev => "jobs-pipeline-dev".to_string(),
            SystemComponent::JobsPipelinePo => "jobs-pipeline-po".to_string(),
            SystemComponent::JobsCoreSidecar => "jobs-core-sidecar".to_string(),
            SystemComponent::Bridge => "bridge".to_string(),
            SystemComponent::Wizard => "wizard".to_string(),
            SystemComponent::Other(s) => crate::filename::slugify(s),
        }
    }
}

impl fmt::Display for SystemComponent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.label())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_match_the_build_plan_wording() {
        assert_eq!(
            SystemComponent::JobsPipelineDev.label(),
            "jobs-pipeline/dev"
        );
        assert_eq!(SystemComponent::JobsPipelinePo.label(), "jobs-pipeline/po");
        assert_eq!(
            SystemComponent::JobsCoreSidecar.label(),
            "jobs-core sidecar"
        );
        assert_eq!(SystemComponent::Bridge.label(), "bridge");
        assert_eq!(SystemComponent::Wizard.label(), "wizard");
    }

    #[test]
    fn slugs_are_filename_safe() {
        assert_eq!(SystemComponent::JobsPipelineDev.slug(), "jobs-pipeline-dev");
        assert_eq!(SystemComponent::JobsPipelinePo.slug(), "jobs-pipeline-po");
        assert_eq!(SystemComponent::JobsCoreSidecar.slug(), "jobs-core-sidecar");
    }

    #[test]
    fn other_carries_a_slugified_custom_name() {
        let other = SystemComponent::Other("Record Store".to_string());
        assert_eq!(other.label(), "Record Store");
        assert_eq!(other.slug(), "record-store");
    }
}
