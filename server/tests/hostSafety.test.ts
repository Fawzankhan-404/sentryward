import { afterEach, describe, expect, it } from "vitest";
import { env } from "../src/config/env.ts";
import {
  assertPublicHostname,
  assertSafeLlmBaseUrl,
  isInternalHost,
  isNonPublicAddress,
  isPrivateAddress,
  type Resolve,
} from "../src/lib/hostSafety.ts";
import { trimTrailingSlashes } from "../src/lib/slashes.ts";

const resolver =
  (table: Record<string, string[]>): Resolve =>
  async (hostname) => {
    const addresses = table[hostname];
    if (!addresses) throw new Error(`ENOTFOUND ${hostname}`);
    return addresses.map((address) => ({ address }));
  };

describe("isNonPublicAddress (SSRF guard)", () => {
  it("refuses IETF-assigned, benchmarking, multicast and reserved IPv4 ranges", () => {
    for (const address of ["192.0.0.1", "198.18.0.1", "198.19.255.255", "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255"]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
  });

  it("still refuses the internal ranges", () => {
    for (const address of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "::1", "fd00::1", "fe80::1"]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
  });

  it("refuses IPv4-compatible, Teredo, site-local and multicast IPv6", () => {
    for (const address of ["::7f00:1", "::127.0.0.1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "fec0::1", "ff02::1"]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
  });

  it("refuses translation addresses that carry an internal IPv4, in any spelling", () => {
    for (const address of [
      "64:ff9b::a9fe:a9fe",
      "64:ff9b::169.254.169.254",
      "64:ff9b:0:0:0:0:a9fe:a9fe",
      "0064:ff9b::7f00:1",
      "[64:ff9b::7f00:1]",
      "64:ff9b:1::a9fe:a9fe",
      "2002:7f00:0001::",
      "2002:7f00:1::",
      "2002:a00:1::1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
    ]) {
      expect(isNonPublicAddress(address), address).toBe(true);
    }
  });

  it("refuses local-use NAT64 in a layout it cannot decode", () => {
    expect(isNonPublicAddress("64:ff9b:1:808:8:800::")).toBe(true);
  });

  it("accepts public addresses, including translations of public IPv4", () => {
    for (const address of [
      "8.8.8.8",
      "104.18.1.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "64:ff9b::808:808",
      "64:ff9b::8.8.8.8",
      "2002:808:808::",
      "::ffff:8.8.8.8",
    ]) {
      expect(isNonPublicAddress(address), address).toBe(false);
    }
  });
});

describe("isPrivateAddress (local-only mode)", () => {
  it("does not trust reserved ranges as internal", () => {
    for (const address of ["198.18.0.42", "192.0.0.1", "224.0.0.1", "240.0.0.1", "ff02::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it("classifies translation addresses by the IPv4 they carry", () => {
    expect(isPrivateAddress("64:ff9b::808:808")).toBe(false);
    expect(isPrivateAddress("2002:808:808::")).toBe(false);
    expect(isPrivateAddress("64:ff9b::a00:5")).toBe(true);
    expect(isPrivateAddress("::ffff:7f00:1")).toBe(true);
  });

  it("treats strings that are not addresses as external", () => {
    expect(isPrivateAddress("2002:7f00:1:zz")).toBe(false);
    expect(isPrivateAddress("not-an-ip")).toBe(false);
  });

  it("does not trust a name that resolves to a NAT64 address of a public host", async () => {
    const resolve = resolver({ "api.openai.com": ["64:ff9b::6812:101"], "fake-ip": ["198.18.0.42"] });
    expect(await isInternalHost("api.openai.com", resolve)).toBe(false);
    expect(await isInternalHost("fake-ip", resolve)).toBe(false);
  });
});

describe("assertPublicHostname", () => {
  const resolve = resolver({
    "bench.example": ["198.18.0.1"],
    "metadata.example": ["64:ff9b::a9fe:a9fe"],
    "dns64.example": ["140.82.112.3", "64:ff9b::8c52:7003"],
  });

  it("refuses names that resolve to non-public addresses", async () => {
    await expect(assertPublicHostname("bench.example", "URL", resolve)).rejects.toMatchObject({ status: 400 });
    await expect(assertPublicHostname("metadata.example", "URL", resolve)).rejects.toMatchObject({ status: 400 });
    await expect(assertPublicHostname("[64:ff9b::7f00:1]", "URL", resolve)).rejects.toMatchObject({ status: 400 });
  });

  it("accepts a public host whose DNS64 AAAA record is synthesized", async () => {
    await expect(assertPublicHostname("dns64.example", "URL", resolve)).resolves.toBeUndefined();
  });

  it("refuses a name that does not resolve", async () => {
    await expect(assertPublicHostname("missing.example", "URL", resolve)).rejects.toThrow("Could not resolve");
  });
});

describe("assertSafeLlmBaseUrl", () => {
  const resolve = resolver({ "ollama.lan": ["192.168.1.20"], "router.example": ["140.82.112.3"] });
  const original = { nodeEnv: env.NODE_ENV, allow: env.LLM_ALLOW_PRIVATE_HOSTS };

  afterEach(() => {
    env.NODE_ENV = original.nodeEnv;
    env.LLM_ALLOW_PRIVATE_HOSTS = original.allow;
  });

  it("refuses private hosts in production, over http or https", async () => {
    env.NODE_ENV = "production";
    env.LLM_ALLOW_PRIVATE_HOSTS = false;
    for (const url of ["http://ollama.lan:11434/v1", "http://127.0.0.1:11434/v1", "https://[::1]/v1"]) {
      await expect(assertSafeLlmBaseUrl(url, resolve), url).rejects.toThrow("resolves to a private address");
    }
    await expect(assertSafeLlmBaseUrl("ftp://router.example/v1", resolve)).rejects.toThrow("http or https");
  });

  it("allows public hosts over plain http in production", async () => {
    env.NODE_ENV = "production";
    env.LLM_ALLOW_PRIVATE_HOSTS = false;
    await expect(assertSafeLlmBaseUrl("http://router.example/v1", resolve)).resolves.toBeUndefined();
  });

  it("allows private hosts when LLM_ALLOW_PRIVATE_HOSTS is set, and outside production", async () => {
    env.NODE_ENV = "production";
    env.LLM_ALLOW_PRIVATE_HOSTS = true;
    await expect(assertSafeLlmBaseUrl("http://ollama.lan:11434/v1", resolve)).resolves.toBeUndefined();
    env.NODE_ENV = "development";
    env.LLM_ALLOW_PRIVATE_HOSTS = false;
    await expect(assertSafeLlmBaseUrl("http://127.0.0.1:11434/v1", resolve)).resolves.toBeUndefined();
  });
});

describe("trimTrailingSlashes", () => {
  it("trims only trailing slashes", () => {
    expect(trimTrailingSlashes("https://host/v1///")).toBe("https://host/v1");
    expect(trimTrailingSlashes("https://host/v1")).toBe("https://host/v1");
    expect(trimTrailingSlashes("///")).toBe("");
  });

  it("stays linear on a long run of slashes that does not end the string", () => {
    const started = performance.now();
    trimTrailingSlashes(`${"/".repeat(200_000)}x`);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
