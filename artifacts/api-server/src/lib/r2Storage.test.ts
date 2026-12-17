import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ObjectNotFoundError, ObjectStorageService } from "./objectStorage";
import { r2ConfigFromEnv } from "./r2Storage";

// Minimal in-memory S3/R2 stand-in keyed by URL path.
type Stored = { body: Uint8Array; contentType: string };
let store: Map<string, Stored>;
let requests: Request[];

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = new Request(input as RequestInfo, init);
  requests.push(req);
  const path = decodeURIComponent(new URL(req.url).pathname);
  const item = store.get(path);
  switch (req.method) {
    case "PUT":
      store.set(path, {
        body: new Uint8Array(await req.arrayBuffer()),
        contentType: req.headers.get("content-type") || "",
      });
      return new Response(null, { status: 200 });
    case "HEAD":
      if (!item) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: { "content-type": item.contentType, "content-length": String(item.body.length) },
      });
    case "GET":
      if (!item) return new Response("NoSuchKey", { status: 404 });
      return new Response(item.body, { status: 200, headers: { "content-type": item.contentType } });
    case "DELETE":
      store.delete(path);
      return new Response(null, { status: 204 });
  }
  return new Response(null, { status: 405 });
}

const R2_ENV = {
  R2_ACCOUNT_ID: "acct123",
  R2_ACCESS_KEY_ID: "AKIDEXAMPLE",
  R2_SECRET_ACCESS_KEY: "secretexample",
  R2_BUCKET: "tapboss-files",
};

describe("R2 object storage", () => {
  beforeEach(() => {
    store = new Map();
    requests = [];
    vi.stubGlobal("fetch", fakeFetch);
    for (const [k, v] of Object.entries(R2_ENV)) vi.stubEnv(k, v);
    // Legacy Replit settings present on the server must not win over R2.
    vi.stubEnv("PRIVATE_OBJECT_DIR", "/replit-bucket/private");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("is only enabled when all four R2 settings are present", () => {
    expect(r2ConfigFromEnv({ ...R2_ENV })).not.toBeNull();
    expect(r2ConfigFromEnv({ ...R2_ENV, R2_BUCKET: "" })).toBeNull();
    expect(r2ConfigFromEnv({})).toBeNull();
  });

  it("uploads, reads back and deletes a private object", async () => {
    const svc = new ObjectStorageService();
    const path = await svc.uploadPrivateObject(Buffer.from("hello r2"), "text/plain", "meeting-audio");
    expect(path).toMatch(/^\/objects\/meeting-audio\/[0-9a-f-]{36}$/);

    const put = requests.find((r) => r.method === "PUT")!;
    expect(put.url).toMatch(
      /^https:\/\/acct123\.r2\.cloudflarestorage\.com\/tapboss-files\/objects\/meeting-audio\//,
    );
    expect(put.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);

    const file = await svc.getObjectEntityFile(path);
    expect((await file.download())[0].toString()).toBe("hello r2");
    const [meta] = await file.getMetadata();
    expect(meta).toMatchObject({ contentType: "text/plain", size: 8 });

    const res = await svc.downloadObject(file);
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toBe("hello r2");

    await svc.deletePrivateObject(path);
    await expect(svc.getObjectEntityFile(path)).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("returns the app's not-found error for missing objects and bad paths", async () => {
    const svc = new ObjectStorageService();
    await expect(svc.getObjectEntityFile("/objects/uploads/missing")).rejects.toBeInstanceOf(ObjectNotFoundError);
    await expect(svc.getObjectEntityFile("/objects/../etc/passwd")).rejects.toBeInstanceOf(ObjectNotFoundError);
    await expect(svc.getObjectEntityFile("/elsewhere/x")).rejects.toBeInstanceOf(ObjectNotFoundError);
  });

  it("finds public assets under the public prefix", async () => {
    store.set("/tapboss-files/public/logo.png", { body: new Uint8Array([1, 2, 3]), contentType: "image/png" });
    const svc = new ObjectStorageService();
    expect(await svc.searchPublicObject("logo.png")).not.toBeNull();
    expect(await svc.searchPublicObject("nope.png")).toBeNull();
    expect(await svc.searchPublicObject("../secret")).toBeNull();
  });

  it("saves at an existing /objects path used by the upload route", async () => {
    const svc = new ObjectStorageService();
    const url = await svc.getObjectEntityUploadURL();
    await svc.saveObjectAtPath(url, Buffer.from([9]), "application/octet-stream");
    expect(store.has(`/tapboss-files/objects/${url.slice("/objects/".length)}`)).toBe(true);
  });
});
