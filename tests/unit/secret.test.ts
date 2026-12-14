import { describe, expect, it } from "vitest";
import { secretRequestCommand } from "../../server/bbside";

const base = { names: ["RECEIPTS_TOKEN"], writeEnv: null, purpose: null, thread: null, overwrite: false };

describe("secretRequestCommand", () => {
	it("quotes names, the env file and the purpose", () => {
		expect(
			secretRequestCommand({ ...base, names: ["A", "_B2"], writeEnv: "/abs/.env", purpose: "Lumen's uploads" }),
		).toBe("bb secret request 'A' '_B2' --write-env '/abs/.env' --purpose 'Lumen'\\''s uploads'");
	});
});
