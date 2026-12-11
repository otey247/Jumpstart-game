// Signing out on this device. The hosted client implements it: end the session on the server, then clear this
// device's copies of workshop data (IndexedDB), its preferences and undo (clearUndo), release open stores, and
// open the signed-out page. Views call it from their sign-out or leave controls and show its error as a toast.

/** Where a person lands after signing out. */
export const SIGNED_OUT_PATH = "/signed-out";

/** End the session and clear this device's workshop data. Rejects with a message a person can act on. */
export async function signOut(): Promise<void> {
  throw new Error("Signing out isn't available yet. Close the browser to end the session.");
}
