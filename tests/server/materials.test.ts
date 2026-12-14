// Materials against a real open-board: a file an orchestrator attaches the way vb does
// (POST /attachments, then a reply carrying it), read back through Board.attachment with the
// plugin's token. The route streams only what the task or item itself offers.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Board } from "../../server/board/board";
import type { Material } from "../../shared/model";
import type { Identity, ObClient } from "../../server/board/client";
import { LABEL, type WireMessage } from "../../server/board/vocab";
import { fileItem, fileTask, freshBoard, openBoard, project, until, who } from "./helpers";

const open: Board[] = [];
afterEach(() => {
	for (const b of open.splice(0)) b.close();
});
const track = (b: Board) => (open.push(b), b);

/** What the UI sends the route: the material's own `on` and attachment id. */
function opened(board: Board, m: Material | undefined, range: string | null = null) {
	if (m?.open.is !== "attachment") throw new Error(`not an attachment: ${m?.name}`);
	return board.attachment(m.open.on, m.open.attachmentId, range);
}

/** What `vb reply <id> --attach <file>` sends: the bytes, then a reply naming the attachment. */
async function attach(client: ObClient, as: Identity, re: string, name: string, type: string, body: string) {
	const res = await fetch(`${client.boardUrl}/attachments`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${as.token}`,
			...(as.profile ? { "x-board-profile": as.profile } : {}),
			"content-type": type,
			"x-board-filename": encodeURIComponent(name),
		},
		body,
	});
	expect(res.status).toBe(201);
	const { attachment } = (await res.json()) as { attachment: { id: string } };
	const r = await client.call<{ message: WireMessage }>(as, "POST", "/messages", {
		body: { re, text: `Attached ${name}`, attachments: [attachment.id], labels: { [LABEL.outcome]: "build" } },
	});
	return { id: attachment.id, reply: r.message };
}

describe("materials", () => {
	it("offers a task's attachment and paths, and streams the attachment with the plugin's token", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client, undefined, false));
		await project(board, "proj_bra", "Branding");
		const t = await client.createTask(who.orch("bra"), {
			channel: "tasks/bra",
			text: 'Case study\n\nDraft at /Users/ada/notes/Case studies/Northwind.md, sources in "Northwind - sources.md".',
		});
		const draft = "# Northwind\n\nSavings, rewritten.";
		const md = await attach(client, who.orch("bra"), t.task.id, "Northwind.md", "text/markdown", draft);
		const secret = await attach(client, who.orch("bra"), t.task.id, "api-token.txt", "text/plain", "nope");

		// A server starting now: its snapshot holds the task.
		const reader = track(await openBoard(client, undefined, false));
		const materials = await reader.materials(t.task.id);
		expect(materials.map((m) => [m.name, m.open.is])).toEqual([
			["Northwind.md", "host"],
			["Northwind - sources.md", "host"],
			["Northwind.md", "attachment"],
		]);

		// The file sits on a reply, as `vb reply --attach` puts it; it opens through the task.
		const offered = materials.find((m) => m.open.is === "attachment")!;
		expect(offered.open).toMatchObject({ on: t.task.id, attachmentId: md.id });
		const got = await opened(reader, offered);
		expect(got.name).toBe("Northwind.md");
		expect(await got.res.text()).toBe(draft);

		const part = await opened(reader, offered, "bytes=0-14");
		expect(part.res.status).toBe(206);
		expect(await part.res.text()).toBe("# Northwind\n\nSa");

		// A credential-like name is never offered, so never served, though OB holds it.
		await expect(reader.attachment(t.task.id, secret.id, null)).rejects.toThrow(/isn't one of/);
		// Nor is another thread's file under this task.
		const other = await fileTask(client, "bra", "Other");
		const elsewhere = await attach(client, who.orch("bra"), other.id, "notes.md", "text/markdown", "x");
		await expect(reader.attachment(t.task.id, elsewhere.id, null)).rejects.toThrow(/isn't one of/);
	});

	it("reads an item's attachments from its replies in the projection", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await project(board, "proj_lin", "Linden");
		const t = await fileTask(client, "lin", "Receipt view");
		const item = await fileItem(client, "lin", t.id, {
			kind: "review",
			ask: "Check the receipt screenshot",
			why: "The view is built.",
			steps: [{ do: "Open the screenshot", where: "/Users/ada/shots/receipts.png", check: "Totals line up." }],
			evidence: [{ label: "Spec", path: "laptop:/Users/ada/specs/receipts.md" }],
		});
		const shot = await attach(client, who.orch("lin"), item.id, "receipts.png", "image/png", "PNGDATA");
		const materials = await until(
			() => {
				const m = board.p.item(item.id, Date.now())?.materials;
				return m && m.length === 4 ? m : null;
			},
			"the item's materials with the reply's attachment",
		);
		expect(materials.map((m) => [m.label ?? m.name, m.from])).toEqual([
			["Spec", "Evidence"],
			["receipts.png", "Item"],
			["notes.md", "Item"],
			["receipts.png", "Outcome: build"],
		]);
		const offered = materials.find((m) => m.open.is === "attachment")!;
		expect(offered.open).toMatchObject({ on: item.id, attachmentId: shot.id });
		const got = await opened(board, offered);
		expect(got.type).toBe("image/png");
		expect(await got.res.text()).toBe("PNGDATA");
	});

	it("reads a work task's thread from OB again only after it changed", async () => {
		const client = await freshBoard();
		const board = track(await openBoard(client));
		await project(board, "proj_bra", "Branding");
		const t = await fileTask(client, "bra", "Case study");
		await until(() => board.p.isWorkTask(t.id) || null, "the task on the board");
		const reads = vi.spyOn(board.ui, "allReplies");

		await attach(client, who.orch("bra"), t.id, "draft.md", "text/markdown", "# Draft");
		await until(() => board.p.threadRev.get(t.id) || null, "the reply on the board");
		const first = await board.materials(t.id);
		expect(first.map((m) => m.name)).toEqual(["draft.md"]);
		// Held cards re-read on every publish; nothing changed, so OB isn't asked again.
		await board.materials(t.id);
		await opened(board, first[0]);
		expect(reads).toHaveBeenCalledTimes(1);

		const rev = board.p.threadRev.get(t.id)!;
		await attach(client, who.orch("bra"), t.id, "chart.png", "image/png", "PNG");
		await until(() => (board.p.threadRev.get(t.id)! > rev) || null, "the second reply on the board");
		expect((await board.materials(t.id)).map((m) => m.name)).toEqual(["draft.md", "chart.png"]);
		expect(reads).toHaveBeenCalledTimes(2);
	});
});
