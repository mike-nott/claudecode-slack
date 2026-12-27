import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFiles, getFile, localPath, safeName, uploadFile } from "../src/files";

let dir: string;
let server: Server | undefined;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "ccs-"))));
afterEach(() => {
  server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`;
}

describe("sending files", () => {
  it("uploads the exact bytes and reports the size first", async () => {
    const bytes = Buffer.from([0, 255, 10, 13, 7]);
    writeFileSync(join(dir, "chart.png"), bytes);
    let got = Buffer.alloc(0);
    const url = await serve(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const c of req) parts.push(c as Buffer);
      got = Buffer.concat(parts);
      res.end("OK");
    });
    const asked: unknown[] = [];
    const [f] = await checkFiles(["chart.png"], dir);
    const up = await uploadFile(f, async (name, length) => (asked.push([name, length]), { upload_url: url, file_id: "F1" }));
    expect(asked).toEqual([["chart.png", 5]]);
    expect(got).toEqual(bytes);
    expect(up).toEqual({ id: "F1", title: "chart.png" });
  });

  it("refuses missing files, folders and empty files before sending anything", async () => {
    mkdirSync(join(dir, "folder"));
    writeFileSync(join(dir, "empty.txt"), "");
    await expect(checkFiles(["nope.png"], dir)).rejects.toThrow("file not found");
    await expect(checkFiles(["folder"], dir)).rejects.toThrow("not a file");
    await expect(checkFiles(["empty.txt"], dir)).rejects.toThrow("empty");
  });

  it("reports a refused upload", async () => {
    writeFileSync(join(dir, "a.txt"), "hi");
    const url = await serve((_q, res) => ((res.statusCode = 500), res.end()));
    const [f] = await checkFiles([join(dir, "a.txt")], "/");
    await expect(uploadFile(f, async () => ({ upload_url: url, file_id: "F1" }))).rejects.toThrow("HTTP 500");
  });

  it("resolves relative, absolute and home paths", () => {
    expect(localPath("a/b.png", "/work")).toBe("/work/a/b.png");
    expect(localPath("/x.png", "/work")).toBe("/x.png");
    expect(localPath("~/x.png", "/work")).not.toContain("~");
  });
});

describe("opening files", () => {
  const send = (res: ServerResponse, name: string, type: string, body: Buffer, extra: Record<string, string> = {}) => {
    res.writeHead(200, { "Content-Type": type, "X-File-Name": encodeURIComponent(name), "X-File-Type": type, ...extra });
    res.end(body);
  };
  const open = (hubUrl: string, id = "F1") => getFile({ hubUrl, key: "ccs_k", id, dir });

  it("saves an image privately and returns the picture", async () => {
    let auth = "";
    const url = await serve((req, res) => ((auth = req.headers.authorization ?? ""), send(res, "Été 1.png", "image/png", Buffer.from("png-bytes"))));
    const f = await open(url);
    expect(auth).toBe("Bearer ccs_k");
    expect(f.path).toBe(join(dir, "F1", "Été 1.png"));
    expect(readFileSync(f.path, "utf8")).toBe("png-bytes");
    expect(statSync(f.path).mode & 0o777).toBe(0o600);
    expect(f.picture).toEqual({ mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64") });
  });

  it("shows the smaller copy of an image that is too large, and says so", async () => {
    const url = await serve((req, res) =>
      req.url!.includes("size=small") ? send(res, "big.png", "image/png", Buffer.from("small")) : send(res, "big.png", "image/png", Buffer.from("original"), { "X-Image-Width": "12000" }),
    );
    const f = await open(url);
    expect(readFileSync(f.path, "utf8")).toBe("original");
    expect(Buffer.from(f.picture!.data, "base64").toString()).toBe("small");
    expect(f.note).toContain("smaller copy");
  });

  it("still saves an image that can't be shown", async () => {
    const url = await serve((req, res) => {
      if (!req.url!.includes("size=small")) return send(res, "logo.svg", "image/svg+xml", Buffer.from("<svg/>"));
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Slack has no smaller copy of this file" }));
    });
    const f = await open(url);
    expect(f.picture).toBeUndefined();
    expect(f.note).toContain("no smaller copy");
    expect(readFileSync(f.path, "utf8")).toBe("<svg/>");
  });

  it("saves other files without a picture, and passes on the hub's reason when refused", async () => {
    const url = await serve((req, res) => {
      if (req.url === "/ws/files/F1") return send(res, "report.pdf", "application/pdf", Buffer.from("pdf"));
      res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not in a linked channel" }));
    });
    expect((await open(url)).picture).toBeUndefined();
    await expect(open(url, "F2")).rejects.toThrow("not in a linked channel");
    await expect(open(url, "../x")).rejects.toThrow("not a Slack file id");
  });

  it("keeps odd file names inside their folder", () => {
    expect(safeName("../../etc/passwd")).not.toContain("/");
    expect(safeName(".env")).toBe("_env");
    expect(safeName("..")).toBe("_");
    expect(safeName("report.pdf")).toBe("report.pdf");
  });
});
