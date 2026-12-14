import { describe, expect, it } from "vitest";
import {
	allowedPath,
	barePathsIn,
	denied,
	deniedName,
	deriveMaterials,
	type MachineInfo,
	offeredAttachment,
	pathsIn,
	resolveMachine,
	splitHostPath,
	viewOf,
} from "../../server/board/materials";
import { disposition, servedAs } from "../../server/files";
import { LABEL } from "../../server/board/vocab";
import { by, item, P, projection, registry, reply, task } from "./wire";

const MAIN = "host_d9h9xivabn";
const MBP = "host_laptop01";
const DIR = "/Users/ada/notes/Case studies";
const BRA2 = `Draft written from section 2.3 of the Contoso offer: ${DIR}/Northwind.md, sources in "Northwind - sources.md". Waiting on Ada's decisions, see the open items.`;

/** main, laptop and desktop; thr_onlaptop runs on laptop, thr_onmain on main, thr_gone has no machine. */
const machines: MachineInfo = {
	byName: (name) =>
		({ main: { hostId: MAIN, name: "main" }, laptop: { hostId: MBP, name: "laptop" }, desktop: { hostId: "host_desktop", name: "desktop" } })[
			name.toLowerCase()
		] ?? null,
	ofThread: (t) =>
		t === "thr_onlaptop" ? { hostId: MBP, name: "laptop" } : t === "thr_onmain" ? { hostId: MAIN, name: "main" } : null,
	main: () => ({ hostId: MAIN, name: "main" }),
};

function braProjection(labels: Record<string, string> = {}) {
	const reg = registry("proj_bra", "bra", "BRA", { orch: "thr_orch" });
	const root = task("bra", 2, "waiting", {
		text: `Write the Northwind case study\n\n${BRA2}`,
		labels: { [LABEL.link("thr_onmain")]: "owner", ...labels },
	});
	const p = projection([reg, root]);
	p.machines = machines;
	return { p, root };
}

describe("paths in text", () => {
	it("reads BRA-2: the full path, and the quoted name in the same folder", () => {
		const paths = pathsIn(BRA2);
		expect(paths).toEqual([`${DIR}/Northwind.md`]);
		expect(barePathsIn(BRA2, paths)).toEqual([`${DIR}/Northwind - sources.md`]);
	});

	it("stops at the extension before punctuation, quotes and brackets", () => {
		expect(pathsIn("Wrote /tmp/out/report.md. Then left.")).toEqual(["/tmp/out/report.md"]);
		expect(pathsIn("See `/Users/x/a b/c.ts` and (/Users/x/d.json)")).toEqual(["/Users/x/a b/c.ts", "/Users/x/d.json"]);
		expect(pathsIn("error at /repo/src/app.ts:42")).toEqual(["/repo/src/app.ts"]);
		expect(pathsIn("[draft](/Users/x/draft.md)")).toEqual(["/Users/x/draft.md"]);
		expect(pathsIn("an archive /data/dump.tar.gz here")).toEqual(["/data/dump.tar.gz"]);
	});

	it("skips URLs, folders, relative paths and prose around a folder", () => {
		expect(pathsIn("https://example.com/docs/page.html")).toEqual([]);
		expect(pathsIn("the repo at /Users/x/src/project is clean")).toEqual([]);
		expect(pathsIn("open ./notes/plan.md or notes/plan.md")).toEqual([]);
		expect(pathsIn("put it in /Users/x/out/ with report.md")).toEqual([]);
		expect(pathsIn("traversal /Users/x/../etc/hosts.txt")).toEqual([]);
	});

	it("joins a bare name only next to a path, as the same kind of file", () => {
		// Two sentences away, and JSON next to Markdown: neither is the folder's file.
		expect(barePathsIn(`Plan at /Users/k/notes/plan.md. Also bump 'package.json' and "config.json" in the repo.`)).toEqual(
			[],
		);
		// The same kind, but on another line.
		expect(barePathsIn(`Plan at /Users/k/notes/plan.md.\nRead "README.md" first.`)).toEqual([]);
		// The same kind, but far along the line.
		expect(barePathsIn(`Plan at /Users/k/notes/plan.md ${"and so on ".repeat(20)} "other.md".`)).toEqual([]);
		// Right after the path, either kind of Markdown, or before it.
		expect(barePathsIn(`Plan at /Users/k/notes/plan.md, notes in "notes.markdown".`)).toEqual([
			"/Users/k/notes/notes.markdown",
		]);
		expect(barePathsIn(`Shots "before.jpg" and /Users/k/shots/after.png`)).toEqual(["/Users/k/shots/before.jpg"]);
		// Text files of different kinds don't join each other.
		expect(barePathsIn(`Log at /Users/k/out/run.log, config in "config.json".`)).toEqual([]);
	});

	it("resolves a bare name only when the text names exactly one folder", () => {
		const two = `Files: /a/one.md and /b/two.md, plus "three.md".`;
		expect(barePathsIn(two)).toEqual([]);
		expect(barePathsIn(`Just "three.md" with no folder.`)).toEqual([]);
		expect(barePathsIn(`In /a/one.md, also "../x.md" and ".env.md"`)).toEqual([]);
	});
});

describe("safety", () => {
	it.each([
		"/Users/ada/app/.env",
		"/Users/ada/app/.env.local",
		"/Users/ada/.npmrc",
		"/Users/ada/.netrc",
		"/Users/ada/.pgpass",
		"/Users/ada/.git-credentials",
		"/Users/ada/certs/server.pem",
		"/Users/ada/certs/server.key",
		"/Users/ada/certs/client.p12",
		"/Users/ada/certs/client.pfx",
		"/Users/ada/.ssh/id_rsa",
		"/Users/ada/.ssh/id_rsa.pub",
		"/Users/ada/keys/id_ed25519.txt",
		"/Users/ada/.ssh/config.txt",
		"/Users/ada/.aws/credentials.ini",
		"/Users/ada/.aws/config.json",
		"/Users/ada/.gnupg/pubring.kbx",
		"/Users/ada/.config/gh/hosts.yml",
		"/Users/ada/.claude.json",
		"/Users/ada/.claude.json.backup",
		"/Users/ada/Library/Keychains/login.keychain-db",
		"/Users/ada/backup/login.keychain",
		"/Users/ada/notes/aws-credentials.md",
		"/Users/ada/notes/client_secret.json",
		"/Users/ada/notes/github-token.txt",
		"/Users/ada/notes/API_TOKEN.md",
		"/Users/ada/repo/.git/config.txt",
		// A credential word on any folder, not only the file.
		"/Users/ada/.config/gcloud/legacy_credentials/me/adc.json",
		"/Users/ada/.config/gcloud/application_default.json",
		"/Users/ada/proj/secrets/prod.json",
		"/Users/ada/proj/tokens/github.json",
		"/Users/ada/proj/Passwords/list.csv",
		// Plain-named credential files.
		"/Users/ada/.codex/auth.json",
		"/Users/ada/proj/auth.json",
		"/Users/ada/proj/prod.env",
		"/Users/ada/.azure/service_principal_entries.json",
		"/Users/ada/proj/service-account.json",
		"/Users/ada/proj/service_account_key.json",
		"/Users/ada/proj/firebase-adminsdk-x1y2.json",
		// Case and Unicode folds a case-insensitive APFS opens as the denied name.
		"/Users/ada/.SSH/known.json",
		"/Users/ada/.awſ/sso/cache/a.json",
		"/Users/ada/.ſsh/a.json",
		"/Users/ada/notes/ſecret.json",
		"/Users/ada/notes/ｓｅｃｒｅｔ.json",
		"/Users/ada/.ＡＷＳ/config.json",
		"/Users/ada/Library/Keychains/8F3A-11/keychain-2.db",
		// ß and ẞ fold to ss on APFS.
		"/Users/ada/.ßh/a.json",
		"/Users/ada/.ẞh/a.json",
		"/Users/ada/notes/paßwords.md",
		"/Users/ada/notes/paẞwords.md",
		"/Users/ada/.paßword-store/a.json",
		// Credential words, whole or joined.
		"/Users/ada/proj/my-tokens/a.json",
		"/Users/ada/notes/Secret Santa.md",
		"/Users/ada/proj/client_secret.json",
		"/Users/ada/proj/accessToken.txt",
		"/Users/ada/proj/apikey.txt",
		"/Users/ada/proj/api-keys/prod.json",
		"/Users/ada/proj/clientsecret.json",
		"/Users/ada/proj/PassWord.md",
		"/Users/ada/proj/userPasswd.md",
		"/Users/ada/proj/AccessTokens/a.md",
		// A stem at the start of a joined word still counts.
		"/Users/ada/notes/passwordlist.txt",
		"/Users/ada/notes/secretkey.txt",
		"/Users/ada/backup/credentialsbackup.json",
		"/Users/ada/notes/tokenfile.txt",
		"/Users/ada/secretstuff/notes.md",
		"/Users/ada/proj/api_key.txt",
		"/Users/ada/proj/secretary-passwords.md",
	])("denies %s", (path) => {
		expect(denied(path)).toBe(true);
		expect(allowedPath(path)).toBe(false);
	});

	it.each([
		`${DIR}/Northwind.md`,
		"/Users/ada/src/app/README.md",
		"/Users/ada/shots/receipt-view.png",
		"/Users/ada/src/app/src/keyboard.ts",
		"/Users/ada/docs/sshd-notes.md",
		// A credential word inside another word isn't one.
		"/Users/ada/src/tokenizer/README.md",
		"/Users/ada/src/secretary/plan.md",
		"/Users/ada/src/app/Tokenizer.ts",
		"/Users/ada/notes/Secretariat notes.md",
		"/Users/ada/notes/passage.md",
		"/Users/ada/notes/keynote.md",
		"/Users/ada/src/Tokenization notes.md",
		"/Users/ada/notes/Secretary pass list.md",
	])("allows %s", (path) => {
		expect(allowedPath(path)).toBe(true);
	});

	it("offers files only: no folder, no extensionless name, nothing relative", () => {
		for (const path of ["/Users/ada/src", "/Users/ada/src/", "/Users/ada/Makefile", "notes/a.md", "/a//b.md"])
			expect(allowedPath(path)).toBe(false);
	});

	it("never lists a credential the task points at, whatever the source", () => {
		const reg = registry("proj_lin", "lin", "LIN");
		const root = item(
			"lin",
			{
				kind: "review",
				ask: "Check the deploy",
				evidence: [
					{ label: "Env", path: "/Users/ada/app/.env.production" },
					{ label: "Key", path: "laptop:/Users/ada/.ssh/id_ed25519" },
				],
			},
			{ id: "500", attachments: [{ id: "att_k", name: "service-account-token.json", type: "application/json", size: 9 }] },
		);
		const p = projection([reg, root, reply(root, "Also /Users/ada/.aws/credentials.md and /Users/ada/app/.npmrc")]);
		p.machines = machines;
		expect(p.item("500", 0)?.materials).toEqual([]);
	});
});

describe("machines", () => {
	it("prefers an explicit host, then threads in order, then main", () => {
		expect(resolveMachine("laptop", ["thr_onmain"], machines)).toEqual({ hostId: MBP, name: "laptop", via: "explicit" });
		expect(resolveMachine(null, ["thr_gone", "thr_onlaptop", "thr_onmain"], machines)).toEqual({
			hostId: MBP,
			name: "laptop",
			via: "thread",
		});
		expect(resolveMachine(null, ["thr_gone", null], machines)).toEqual({ hostId: MAIN, name: "main", via: "main" });
	});

	it("keeps an unknown machine name, with no host id to read from", () => {
		expect(resolveMachine("studio", [], machines)).toEqual({ hostId: null, name: "studio", via: "explicit" });
	});

	it("names main even when bb's machines aren't known yet", () => {
		const none: MachineInfo = { byName: () => null, ofThread: () => null, main: () => null };
		expect(resolveMachine(null, ["thr_onlaptop"], none)).toEqual({ hostId: null, name: "main", via: "main" });
	});

	it("splits a host prefix off an evidence path", () => {
		expect(splitHostPath("laptop:/Users/x/a.md")).toEqual({ host: "laptop", path: "/Users/x/a.md" });
		expect(splitHostPath("/Users/x/a.md")).toEqual({ host: null, path: "/Users/x/a.md" });
	});
});

describe("BRA-2", () => {
	it("gives the draft and its sources, on the owner's machine", () => {
		const { p, root } = braProjection();
		const materials = p.taskMaterials(root, []);
		expect(materials.map((m) => [m.name, m.from, m.view])).toEqual([
			["Northwind.md", "Description", "markdown"],
			["Northwind - sources.md", "Description", "markdown"],
		]);
		expect(materials[0]!.open).toEqual({
			is: "host",
			path: `${DIR}/Northwind.md`,
			machine: { hostId: MAIN, name: "main", via: "thread" },
		});
	});

	it("takes the root's host label over the owner's machine", () => {
		const { p, root } = braProjection({ [LABEL.host]: "laptop" });
		const open = p.taskMaterials(root, [])[0]!.open;
		expect(open.is === "host" && open.machine).toEqual({ hostId: MBP, name: "laptop", via: "explicit" });
	});

	it("reads outcome replies and their attachments, each on its own thread's machine", () => {
		const { p, root } = braProjection();
		const done = reply(root, "Final draft at /Users/ada/out/final.md", {
			by: by(P.orch, "bra"),
			labels: { [LABEL.outcome]: "done", [LABEL.outcomeThread]: "thr_onlaptop" },
			attachments: [{ id: "att_1", name: "chart.png", type: "image/png", size: 120 }],
		});
		const note = reply(root, "Looks fine", { by: by(P.user) });
		const materials = p.taskMaterials(root, [done, note]);
		const final = materials.find((m) => m.name === "final.md")!;
		expect(final.from).toBe("Outcome: done");
		expect(final.open.is === "host" && final.open.machine.name).toBe("laptop");
		expect(materials.find((m) => m.name === "chart.png")).toMatchObject({
			from: "Outcome: done",
			view: "image",
			// The route reads materials by the task's id, so an attachment on a reply opens through the root.
			open: { is: "attachment", attachmentId: "att_1", on: root.id, type: "image/png", size: 120 },
		});
		expect(offeredAttachment(materials, "att_1")?.name).toBe("chart.png");
		expect(offeredAttachment(materials, "att_other")).toBeNull();
	});
});

describe("items", () => {
	it("reads evidence (host prefix, thread, URL), steps, details and replies", () => {
		const reg = registry("proj_lin", "lin", "LIN", { orch: "thr_orch" });
		const root = item(
			"lin",
			{
				kind: "review",
				ask: "Review the receipt view",
				steps: [{ do: "Open the screenshot", where: "/Users/ada/shots/receipts.png", check: "Totals line up." }],
				evidence: [
					{ label: "Spec", path: "laptop:/Users/ada/specs/receipts.md" },
					{ label: "Run log", path: "/Users/ada/logs/run.log", thread: "thr_onlaptop" },
					{ label: "Preview", url: "https://preview.example/receipts" },
					{ label: "Bad link", url: "javascript:alert(1)" },
					{ label: "Worker", thread: "thr_onlaptop" },
				],
			},
			{ id: "501", labels: { [LABEL.source]: "thr_onmain" } },
		);
		const p = projection([reg, root, reply(root, "Updated `/Users/ada/shots/receipts-v2.png`", { by: by(P.orch, "lin") })]);
		p.machines = machines;
		const got = p.item("501", 0)!.materials.map((m) => ({
			name: m.name,
			label: m.label,
			from: m.from,
			where: m.open.is === "host" ? m.open.machine.name : m.open.is,
		}));
		expect(got).toEqual([
			{ name: "receipts.md", label: "Spec", from: "Evidence", where: "laptop" },
			{ name: "run.log", label: "Run log", from: "Evidence", where: "laptop" },
			{ name: "Preview", label: null, from: "Evidence", where: "url" },
			{ name: "receipts.png", label: null, from: "Item", where: "main" },
			{ name: "receipts-v2.png", label: null, from: "Reply by the lin orchestrator", where: "main" },
		]);
	});

	it("lists a file once, with the evidence label, when the text names it too", () => {
		const reg = registry("proj_lin", "lin", "LIN");
		const root = item(
			"lin",
			{ kind: "review", ask: "Check /Users/ada/a/plan.md", evidence: [{ label: "The plan", path: "/Users/ada/a/plan.md" }] },
			{ id: "502" },
		);
		const p = projection([reg, root]);
		p.machines = machines;
		expect(p.item("502", 0)!.materials.map((m) => m.label ?? m.name)).toEqual(["The plan"]);
	});

	it("caps the list", () => {
		const text = Array.from({ length: 80 }, (_, i) => `/tmp/f${i}.md`).join(" ");
		const materials = deriveMaterials(
			[{ messageId: "1", from: "Description", texts: [text], evidence: [], labels: {}, attachments: [] }],
			{ rootId: "1", machines, rootLabels: {}, threads: [] },
		);
		expect(materials).toHaveLength(50);
	});
});

describe("views and the attachment route", () => {
	it("picks a view by extension, then by type", () => {
		expect(viewOf("a.MD")).toBe("markdown");
		expect(viewOf("shot.jpeg")).toBe("image");
		expect(viewOf("page.html")).toBe("html");
		expect(viewOf("data.csv")).toBe("csv");
		expect(viewOf("report.pdf")).toBe("pdf");
		expect(viewOf("blob", "image/png")).toBe("image");
		expect(viewOf("archive.zip")).toBe("other");
	});

	it("shows images, Markdown and text inline; everything else downloads", () => {
		expect(servedAs("chart.png", "image/png", false)).toEqual({ type: "image/png", inline: true });
		expect(servedAs("draft.md", "application/octet-stream", false)).toEqual({
			type: "text/plain; charset=utf-8",
			inline: true,
		});
		expect(servedAs("page.html", "text/html", false)).toEqual({ type: "application/octet-stream", inline: false });
		expect(servedAs("logo.svg", "image/svg+xml", false)).toEqual({ type: "application/octet-stream", inline: false });
		expect(servedAs("chart.png", "image/png", true)).toEqual({ type: "application/octet-stream", inline: false });
	});

	it("quotes the file name safely", () => {
		expect(disposition('Rand "final".md', true)).toBe(
			`inline; filename="Rand _final_.md"; filename*=UTF-8''Rand%20%22final%22.md`,
		);
		expect(disposition("Łódź.pdf", false)).toBe(`attachment; filename="__d_.pdf"; filename*=UTF-8''%C5%81%C3%B3d%C5%BA.pdf`);
	});
});

describe("deniedName", () => {
	it("reads names alone", () => {
		expect(deniedName("prod.env")).toBe(true);
		expect(deniedName("environment.md")).toBe(false);
		expect(deniedName("ſecret.md")).toBe(true);
		expect(deniedName(".env")).toBe(true);
		expect(deniedName("Northwind.md")).toBe(false);
		expect(deniedName("my-secrets.md")).toBe(true);
	});
});
