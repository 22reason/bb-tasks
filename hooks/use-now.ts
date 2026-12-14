import { useEffect, useState } from "react";

/** Refresh relative times and the one-hour answered log while a page stays open. */
export function useNow(enabled = true) {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (!enabled) return;
		const timer = window.setInterval(() => setNow(Date.now()), 60_000);
		return () => window.clearInterval(timer);
	}, [enabled]);
	return now;
}
