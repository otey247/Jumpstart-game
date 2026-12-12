// Why nothing can be changed, in the words every screen uses. Nothing here needs a workshop, so the pages that
// open none (the join page) say the same sentence without loading the companion.

export const LOCK_TEXT = Object.freeze({
  archived: "This workshop is archived. It can be read but not changed.",
  endedGuest: "Your session has ended. Ask the facilitator for a new code.",
  endedStaff: "Your session has ended. Sign in again to make changes.",
});

/** What a screen reader hears when an archived workshop is reactivated while it is open. */
export const REACTIVATED_TEXT = "This workshop is active again. It can be changed.";
