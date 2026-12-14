// The clock the secret countdowns read. Date.now in the app; tests swap `now` for a value they
// move by hand, so a countdown shows exactly what they set however long the run takes.
export const clock = { now: (): number => Date.now() };
