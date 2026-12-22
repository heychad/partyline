//! Keep device ownership separate from saved audio's background processing.

pub struct CaptureSessions<T> {
    active: Option<(String, T)>,
    processing: Vec<(String, T)>,
    exiting: bool,
}

impl<T> CaptureSessions<T> {
    pub const fn new() -> Self {
        Self {
            active: None,
            processing: Vec::new(),
            exiting: false,
        }
    }

    pub fn available(&self) -> bool {
        self.active.is_none() && !self.exiting
    }

    pub fn active(&self) -> Option<&T> {
        self.active.as_ref().map(|(_, session)| session)
    }

    pub fn reserve(&mut self, id: String, session: T) -> bool {
        if !self.available() {
            return false;
        }
        self.active = Some((id, session));
        true
    }

    pub fn process_saved(&mut self, id: &str) {
        if self.active.as_ref().is_some_and(|(active, _)| active == id) {
            self.processing.extend(self.active.take());
        }
    }

    pub fn finish(&mut self, id: &str) {
        if self.active.as_ref().is_some_and(|(active, _)| active == id) {
            self.active = None;
        }
        self.processing.retain(|(processing, _)| processing != id);
    }

    pub fn has_work(&self) -> bool {
        self.active.is_some() || !self.processing.is_empty()
    }

    pub fn processing(&self) -> impl Iterator<Item = (&String, &T)> {
        self.processing.iter().map(|(id, session)| (id, session))
    }

    pub fn begin_exit(&mut self) -> impl Iterator<Item = &T> {
        self.exiting = true;
        self.active()
            .into_iter()
            .chain(self.processing().map(|(_, session)| session))
    }
}

#[cfg(test)]
mod tests {
    use super::CaptureSessions;

    #[test]
    fn old_processing_does_not_block_or_release_the_next_capture() {
        let mut sessions = CaptureSessions::new();
        assert!(sessions.reserve("first".into(), 1));
        assert!(!sessions.reserve("second".into(), 2));
        sessions.process_saved("first");
        assert!(sessions.has_work());
        assert_eq!(sessions.active(), None);
        assert!(sessions.reserve("second".into(), 2));
        sessions.finish("first");
        assert_eq!(sessions.active(), Some(&2));
        sessions.process_saved("second");
        assert_eq!(sessions.begin_exit().copied().collect::<Vec<_>>(), [2]);
        assert!(!sessions.reserve("third".into(), 3));
        sessions.finish("second");
        assert!(!sessions.has_work());
    }
}
