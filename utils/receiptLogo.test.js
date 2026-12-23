const test = require("node:test");
const assert = require("node:assert/strict");
const { inspectLogo, MAX_LOGO_BYTES } = require("./receiptLogo");

// 16×16 one-bit PNG.
const PNG = require("./testPng")(16, 16);

test("a real PNG is recognised from its content", () => {
  assert.deepEqual(inspectLogo(PNG), { contentType: "image/png", width: 16, height: 16 });
});

test("disguised, damaged, padded and oversized files are refused", () => {
  assert.match(inspectLogo(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`)).error, /Format/);
  assert.match(inspectLogo(Buffer.from("GIF89a".padEnd(64, "x"))).error, /Format/);
  assert.match(inspectLogo(Buffer.concat([PNG, Buffer.from("<script>alert(1)</script>")])).error, /illisible/);
  const damaged = Buffer.from(PNG);
  damaged[damaged.length - 20] ^= 0xff;
  assert.match(inspectLogo(damaged).error, /illisible/);
  assert.match(inspectLogo(PNG.subarray(0, 50)).error, /illisible/);
  assert.match(inspectLogo(Buffer.concat([PNG, Buffer.alloc(MAX_LOGO_BYTES)])).error, /dépasse/);
  assert.match(inspectLogo(require("./testPng")(8, 8)).error, /trop petite/);
  assert.match(inspectLogo(require("./testPng")(1300, 20)).error, /trop grande/);
  assert.ok(inspectLogo({}).error);
});

test("JPEG and WebP sizes are read from their headers", () => {
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.alloc(14),
    Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 40, 0, 60, 1, 1, 0x11, 0, 0xff, 0xda]), Buffer.alloc(8), Buffer.from([0xff, 0xd9]),
  ]);
  assert.deepEqual(inspectLogo(jpeg), { contentType: "image/jpeg", width: 60, height: 40 });
  const webp = Buffer.alloc(40);
  webp.write("RIFF", 0, "latin1"); webp.writeUInt32LE(32, 4); webp.write("WEBPVP8L", 8, "latin1");
  webp[20] = 0x2f; webp.writeUInt32LE((59) | (39 << 14), 21);
  assert.deepEqual(inspectLogo(webp), { contentType: "image/webp", width: 60, height: 40 });
});
