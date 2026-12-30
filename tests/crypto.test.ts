// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { utf8Encode } from "../src/proto/protocol.ts";
import {
  bytesToHex,
  encodeSha256BitLength,
  hashBlobStreaming,
  Sha256,
  sha256Hex,
} from "../src/proto/sha256.ts";
import {
  aeadOpen,
  aeadSeal,
  ChaCha20Stream,
  chacha20Xor,
  deriveHttpReqKey,
  deriveHttpRespKey,
  deriveSessionKeys,
  EMPTY_SHA256_HEX,
  HANDSHAKE_TIMEOUT_MS,
  hkdfExpand,
  hmacSha256,
  openMqttStatus,
  peekRecord,
  RecType,
  ReplayWindow,
  sealMqttStatus,
  sealRecord,
  sealRecordAead,
  SEC_OVERHEAD,
  SEC_STATUS_MAX_SIZE,
  SEC_VER_ALG,
  SEC_VER_ALG_AEAD,
  signHttpReq,
  signHttpResp,
  verifyRecordMac,
  SecSession,
} from "../src/proto/sec.ts";

test("sha256 standard FIPS 180-4 vectors", () => {
  assert.equal(
    sha256Hex(""),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assert.equal(
    sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assert.equal(
    sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
  );
  // 1,000,000 'a' characters (multi-chunk)
  const h = new Sha256();
  const block = new Uint8Array(1000).fill(0x61);
  for (let i = 0; i < 1000; i += 1) {
    h.update(block);
  }
  assert.equal(
    h.digestHex(),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
  // Idempotent digest() call
  assert.equal(
    h.digestHex(),
    "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
  );
});

test("sha256 streaming multi-chunk & >1MB random buffer parity with node:crypto", async () => {
  const raw = crypto.randomBytes(1_234_567);
  const expected = crypto.createHash("sha256").update(raw).digest("hex");

  // Odd chunk sizes crossing 64B boundaries
  const h = new Sha256();
  const sizes = [1, 7, 55, 56, 63, 64, 65, 127, 4093, 65536];
  let pos = 0;
  let si = 0;
  while (pos < raw.length) {
    const step = sizes[si % sizes.length];
    si += 1;
    const end = Math.min(pos + step, raw.length);
    h.update(raw.subarray(pos, end));
    pos = end;
  }
  assert.equal(h.digestHex(), expected);

  // hashBlobStreaming on >1MB Blob and 0B Blob
  let progressCalls = 0;
  const blobRes = await hashBlobStreaming(new Blob([raw]), 65536, (loaded, total) => {
    progressCalls += 1;
    assert.ok(loaded <= total);
  });
  assert.equal(blobRes.size, raw.length);
  assert.equal(blobRes.sha256, expected);
  assert.ok(progressCalls > 10);

  const emptyRes = await hashBlobStreaming(new Blob([]));
  assert.equal(emptyRes.size, 0);
  assert.equal(
    emptyRes.sha256,
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
});

test("sha256 >=512MB 64-bit bit-length encoding & non-zero byteOffset subarrays", () => {
  const cases: Array<[number, number, number]> = [
    [0, 0, 0],
    [0x1fffffff, 0, 0xfffffff8], // 512MB - 1
    [0x20000000, 1, 0], // exact 512MB
    [0x20000001, 1, 8], // 512MB + 1
    [0x40000000, 2, 0], // 1GB
    [0x100000000, 8, 0], // 4GB
    [0x20000007b, 16, 0x3d8], // 8GB + 123 bytes
  ];
  for (const [bytes, expHi, expLo] of cases) {
    const [hi, lo] = encodeSha256BitLength(bytes);
    assert.equal(hi, expHi, `hi mismatch for ${bytes}`);
    assert.equal(lo, expLo, `lo mismatch for ${bytes}`);
    const big = BigInt(bytes) * 8n;
    assert.equal(BigInt(hi), big >> 32n);
    assert.equal(BigInt(lo), big & 0xffffffffn);
  }

  // Non-zero byteOffset subarray with poisoned prefix/suffix bytes
  const backing = new Uint8Array(4096).fill(0xee);
  const inner = crypto.randomBytes(517);
  backing.set(inner, 13);
  const slice = backing.subarray(13, 13 + inner.length);
  assert.equal(slice.byteOffset, 13);
  const expected = crypto.createHash("sha256").update(inner).digest("hex");
  assert.equal(sha256Hex(slice), expected);

  // Streaming with non-zero byteOffset subarrays of odd sizes
  const h = new Sha256();
  h.update(backing.subarray(13, 13 + 19));
  h.update(backing.subarray(13 + 19, 13 + 19 + 193));
  h.update(backing.subarray(13 + 19 + 193, 13 + inner.length));
  assert.equal(h.digestHex(), expected);
});

test("pure-TS HMAC-SHA256, HKDF-SHA256, HTTP signing, record layer & 64-bit ReplayWindow parity with node:crypto", () => {
  const key = "test-secret-key-0123456789-abcdefghijklmnopqrstuvwxyz-long-key-over-64-bytes-check";
  const msg = "opslet-hmac-parity-test";
  const expectedHmac = crypto.createHmac("sha256", key).update(msg).digest("hex");
  assert.equal(bytesToHex(hmacSha256(key, msg)), expectedHmac);

  const nInit = new Uint8Array(16).fill(0x11);
  const nResp = new Uint8Array(16).fill(0x22);
  const derived = deriveSessionKeys("sk-demo", nInit, nResp, "ws-dir");
  const nodeOkm = Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from("sk-demo"), Buffer.concat([nInit, nResp]), Buffer.from("opslet-sec-v1|ws-dir"), 72),
  );
  const expectedSid = nodeOkm.readBigUInt64BE(0) || 1n;
  assert.equal(derived.sid, expectedSid);
  assert.equal(bytesToHex(derived.kC2a), nodeOkm.subarray(8, 40).toString("hex"));
  assert.equal(bytesToHex(derived.kA2c), nodeOkm.subarray(40, 72).toString("hex"));

  const reqSig = signHttpReq(
    "sk-demo",
    "POST",
    "/v1/rpc",
    "",
    "",
    1700000000000,
    "00112233445566778899aabbccddeeff",
    EMPTY_SHA256_HEX,
  );
  const expReqSig = crypto
    .createHmac("sha256", "sk-demo")
    .update(
      `opslet-http-req-v1\nPOST\n/v1/rpc\n\n\n1700000000000\n00112233445566778899aabbccddeeff\n${EMPTY_SHA256_HEX}`,
    )
    .digest("hex");
  assert.equal(reqSig, expReqSig);

  const respSig = signHttpResp(
    "sk-demo",
    200,
    "POST",
    "/v1/rpc",
    "",
    "",
    "00112233445566778899aabbccddeeff",
    1700000000123,
    "ffeeddccbbaa99887766554433221100",
    EMPTY_SHA256_HEX,
  );
  const expRespSig = crypto
    .createHmac("sha256", "sk-demo")
    .update(
      `opslet-http-resp-v1\n200\nPOST\n/v1/rpc\n\n\n00112233445566778899aabbccddeeff\n1700000000123\nffeeddccbbaa99887766554433221100\n${EMPTY_SHA256_HEX}`,
    )
    .digest("hex");
  assert.equal(respSig, expRespSig);

  // 20B outer security record roundtrip & tamper rejection
  const sealed = sealRecord(
    RecType.DATA_CTRL,
    derived.sid,
    1n,
    derived.kC2a,
    "ws-dir:c2a",
    utf8Encode('{"v":1}'),
  );
  const rec = peekRecord(sealed);
  assert.ok(rec !== null);
  assert.equal(rec.flags, RecType.DATA_CTRL);
  assert.equal(rec.sid, derived.sid);
  assert.equal(rec.seq, 1n);
  assert.equal(verifyRecordMac(sealed, derived.kC2a, "ws-dir:c2a"), true);
  assert.equal(verifyRecordMac(sealed, derived.kC2a, "ws-dir:a2c"), false);
  const tampered = sealed.slice();
  tampered[20] ^= 0x01;
  assert.equal(verifyRecordMac(tampered, derived.kC2a, "ws-dir:c2a"), false);

  // 64-bit sliding replay window boundary tests
  const win = new ReplayWindow();
  assert.equal(win.check(0n), false);
  assert.equal(win.check(1n), true);
  win.accept(1n);
  assert.equal(win.check(1n), false);
  win.accept(65n);
  assert.equal(win.check(1n), false); // diff == 64 -> outside window
  assert.equal(win.check(2n), true); // diff == 63 -> inside window
  win.accept(2n);
  assert.equal(win.check(2n), false);
});

test("SecSession activeSid, verifyReset and cross-ctrl_id AAD isolation", () => {
  const sk = "mqtt-test-sk-0123456789";
  const keyBytes = utf8Encode(sk);
  const ctrlA = "c-aaaaaaaaaaaaaaaaaaaaaaaa";
  const ctrlB = "c-bbbbbbbbbbbbbbbbbbbbbbbb";
  const channelA = `mqtt:opslet/node1/c/${ctrlA}`;
  const aadDownA = `mqtt:c2a:opslet/node1/c/${ctrlA}/ctrl/down`;
  const aadUpA = `mqtt:a2c:opslet/node1/c/${ctrlA}/ctrl/up`;
  const aadUpB = `mqtt:a2c:opslet/node1/c/${ctrlB}/ctrl/up`;
  const aadDownB = `mqtt:c2a:opslet/node1/c/${ctrlB}/ctrl/down`;

  const secA = new SecSession();
  assert.equal(secA.activeSid, 0n);
  assert.equal(secA.isReady, false);
  const initPkt = secA.buildInit(sk, aadDownA, "node1");
  const initRec = peekRecord(initPkt);
  assert.ok(initRec);
  const nonceInit = initRec.payload.subarray(0, 16);
  const nonceResp = new Uint8Array(16).fill(0x42);
  const derived = deriveSessionKeys(sk, nonceInit, nonceResp, channelA);
  const respPayload = new Uint8Array(32);
  respPayload.set(nonceInit, 0);
  respPayload.set(nonceResp, 16);
  const respPkt = sealRecord(
    RecType.AUTH_RESP,
    derived.sid,
    0n,
    keyBytes,
    aadUpA,
    respPayload,
  );
  assert.equal(secA.handleResp(sk, aadUpA, channelA, respPkt), true);
  assert.equal(secA.activeSid, derived.sid);
  assert.equal(secA.isReady, true);

  const resetSeed = new Uint8Array(16).fill(0x55);
  const resetPkt = sealRecord(RecType.AUTH_RESET, derived.sid, 0n, keyBytes, aadUpA, resetSeed);
  assert.equal(resetPkt.byteLength, 52);
  assert.equal(secA.verifyReset(sk, aadUpA, resetPkt), true);
  assert.equal(secA.verifyReset(sk, aadUpB, resetPkt), false);
  assert.equal(secA.verifyReset("wrong-sk", aadUpA, resetPkt), false);

  const wrongSidPkt = sealRecord(
    RecType.AUTH_RESET,
    derived.sid + 1n,
    0n,
    keyBytes,
    aadUpA,
    resetSeed,
  );
  assert.equal(secA.verifyReset(sk, aadUpA, wrongSidPkt), false);

  const wrongFlagsPkt = sealRecord(
    RecType.DATA_CTRL,
    derived.sid,
    0n,
    keyBytes,
    aadUpA,
    resetSeed,
  );
  assert.equal(secA.verifyReset(sk, aadUpA, wrongFlagsPkt), false);
  assert.equal(secA.verifyReset(sk, aadUpA, resetPkt.slice(0, 51)), false);
  const longer = new Uint8Array(53);
  longer.set(resetPkt, 0);
  assert.equal(secA.verifyReset(sk, aadUpA, longer), false);

  // Cross ctrl_id isolation for DATA_CTRL AAD.
  const serverData = sealRecord(
    RecType.DATA_CTRL,
    derived.sid,
    1n,
    derived.kA2c,
    aadUpA,
    utf8Encode('{"type":"resp"}'),
  );
  assert.equal(secA.unwrapData(aadUpB, serverData).ok, false);
  assert.equal(secA.unwrapData(aadUpA, serverData).ok, true);

  // Wrap-side AAD mismatch check.
  const outbound = secA.wrapData(RecType.DATA_CTRL, aadDownA, utf8Encode("hi"));
  assert.equal(verifyRecordMac(outbound.pkt, derived.kC2a, aadDownA), true);
  assert.equal(verifyRecordMac(outbound.pkt, derived.kC2a, aadDownB), false);
});

test("pure-TS RFC 8439 ChaCha20, Poly1305 AEAD, overflow guard & node:crypto parity", () => {
  const hex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
  const pt = utf8Encode(
    "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
  );

  // RFC 8439 Section 2.4.2 ChaCha20 vector
  const ccKey = hex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
  const ccNonce = hex("000000000000004a00000000");
  const expCc = hex(
    "6e2e359a2568f98041ba0728dd0d6981e97e7aec1d4360c20a27afccfd9fae0b" +
      "f91b65c5524733ab8f593dabcd62b3571639d624e65152ab8f530c359f0861d8" +
      "07ca0dbf500d6a6156a38e088a22b65e52bc514d16ccf806818ce91ab7793736" +
      "5af90bbf74a35be6b40b8eedf2785e42874d",
  );
  assert.equal(bytesToHex(chacha20Xor(ccKey, ccNonce, pt, 1)), bytesToHex(expCc));

  // Streaming odd chunks must match bit-for-bit
  const st = new ChaCha20Stream(ccKey, ccNonce, 1);
  const out = new Uint8Array(pt.byteLength);
  let off = 0;
  for (const step of [1, 7, 63, 1, 42]) {
    out.set(st.process(pt.subarray(off, off + step)), off);
    off += step;
  }
  st.wipe();
  assert.equal(bytesToHex(out), bytesToHex(expCc));

  // chacha20Xor validates key/nonce even on empty input
  assert.throws(() => chacha20Xor(new Uint8Array(31), ccNonce, new Uint8Array(0)));
  assert.throws(() => chacha20Xor(ccKey, new Uint8Array(11), new Uint8Array(0)));
  assert.equal(chacha20Xor(ccKey, ccNonce, new Uint8Array(0)).byteLength, 0);

  // 32-bit block counter overflow fail-closed guard
  const ov = new ChaCha20Stream(ccKey, ccNonce, 0xffffffff);
  assert.equal(ov.process(new Uint8Array(64)).byteLength, 64);
  assert.throws(() => ov.process(new Uint8Array(1)), /overflow/);
  ov.wipe();

  // RFC 8439 Section 2.8.2 ChaCha20-Poly1305 AEAD vector
  const aKey = hex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f");
  const aNonce = hex("070000004041424344454647");
  const aAad = hex("50515253c0c1c2c3c4c5c6c7");
  const expAeadCt = hex(
    "d31a8d34648e60db7b86afbc53ef7ec2a4aded51296e08fea9e2b5a736ee62d6" +
      "3dbea45e8ca9671282fafb69da92728b1a71de0a9e060b2905d6a5b67ecd3b36" +
      "92ddbd7f2d778b8c9803aee328091b58fab324e4fad675945585808b4831d7bc" +
      "3ff4def08e4b7a9de576d26586cec64b6116",
  );
  const expAeadTag = hex("1ae10b594f09e26a7e902ecbd0600691");
  const sealed = aeadSeal(aKey, aNonce, aAad, pt);
  assert.equal(bytesToHex(sealed.ciphertext), bytesToHex(expAeadCt));
  assert.equal(bytesToHex(sealed.tag), bytesToHex(expAeadTag));
  const opened = aeadOpen(aKey, aNonce, aAad, sealed.ciphertext, sealed.tag);
  assert.ok(opened !== null);
  assert.equal(bytesToHex(opened), bytesToHex(pt));

  // Tampered ct / tag / aad rejected
  const badCt = sealed.ciphertext.slice();
  badCt[0] ^= 0x01;
  assert.equal(aeadOpen(aKey, aNonce, aAad, badCt, sealed.tag), null);
  const badTag = sealed.tag.slice();
  badTag[15] ^= 0x80;
  assert.equal(aeadOpen(aKey, aNonce, aAad, sealed.ciphertext, badTag), null);
  const badAad = aAad.slice();
  badAad[0] ^= 0x01;
  assert.equal(aeadOpen(aKey, aNonce, badAad, sealed.ciphertext, sealed.tag), null);

  // Random parity against Node OpenSSL chacha20-poly1305 across varied sizes
  for (const sz of [0, 1, 15, 16, 17, 63, 64, 65, 255, 1024]) {
    const k = crypto.randomBytes(32);
    const n = crypto.randomBytes(12);
    const aad = crypto.randomBytes(sz % 23);
    const msg = crypto.randomBytes(sz);
    const cipher = crypto.createCipheriv("chacha20-poly1305", k, n, { authTagLength: 16 });
    cipher.setAAD(aad);
    const nodeCt = Buffer.concat([cipher.update(msg), cipher.final()]);
    const nodeTag = cipher.getAuthTag();
    const tsRes = aeadSeal(k, n, aad, msg);
    assert.equal(bytesToHex(tsRes.ciphertext), nodeCt.toString("hex"));
    assert.equal(bytesToHex(tsRes.tag), nodeTag.toString("hex"));
    const dec = aeadOpen(k, n, aad, tsRes.ciphertext, tsRes.tag);
    assert.ok(dec !== null && bytesToHex(dec) === bytesToHex(msg));
  }
});

test("sec.ts optional payload encryption, AEAD session, HTTP ENC & MQTT encrypted status", () => {
  const sk = "test-sk-028-web";
  const reqNonce = "0123456789abcdef0123456789abcdef";
  const respNonce = "fedcba9876543210fedcba9876543210";

  // HTTP ENC HKDF key derivation parity with node:crypto
  const rk = deriveHttpReqKey(sk, reqNonce, "");
  const nodeRkOkm = Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(sk), Buffer.from(reqNonce, "hex"), Buffer.from("opslet-http-enc-req-v1|"), 44),
  );
  assert.equal(bytesToHex(rk.key), nodeRkOkm.subarray(0, 32).toString("hex"));
  assert.equal(bytesToHex(rk.nonce), nodeRkOkm.subarray(32, 44).toString("hex"));

  const rp = deriveHttpRespKey(sk, reqNonce, respNonce, "node-1");
  const nodeRpOkm = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(sk),
      Buffer.concat([Buffer.from(reqNonce, "hex"), Buffer.from(respNonce, "hex")]),
      Buffer.from("opslet-http-enc-resp-v1|node-1"),
      44,
    ),
  );
  assert.equal(bytesToHex(rp.key), nodeRpOkm.subarray(0, 32).toString("hex"));
  assert.equal(bytesToHex(rp.nonce), nodeRpOkm.subarray(32, 44).toString("hex"));

  // HTTP ENC signatures differ from plaintext signatures
  const plainReqSig = signHttpReq(sk, "POST", "/v1/rpc", "", "", 1700000000000, reqNonce, EMPTY_SHA256_HEX, false);
  const encReqSig = signHttpReq(sk, "POST", "/v1/rpc", "", "", 1700000000000, reqNonce, EMPTY_SHA256_HEX, true);
  assert.ok(plainReqSig !== encReqSig);
  const plainRespSig = signHttpResp(sk, 200, "POST", "/v1/rpc", "", "", reqNonce, 1700000000100, respNonce, EMPTY_SHA256_HEX, false);
  const encRespSig = signHttpResp(sk, 200, "POST", "/v1/rpc", "", "", reqNonce, 1700000000100, respNonce, EMPTY_SHA256_HEX, true);
  assert.ok(plainRespSig !== encRespSig);

  // AEAD SecSession handshake (0x12), DATA_CTRL/DATA_FRAME/0B round-trip, replay & verMismatch
  const sess = new SecSession({ encrypt: true });
  assert.equal(sess.expectedVerAlg, SEC_VER_ALG_AEAD);
  const initPkt = sess.buildInit(sk, "ws-dir:c2a", "");
  const initRec = peekRecord(initPkt);
  assert.ok(initRec !== null && initRec.verAlg === SEC_VER_ALG_AEAD);
  const nInit = initRec.payload.subarray(0, 16);
  const nResp = new Uint8Array(16).fill(0x5a);
  const keys = deriveSessionKeys(sk, nInit, nResp, "ws-dir", true);
  const respPayload = new Uint8Array(32);
  respPayload.set(nInit, 0);
  respPayload.set(nResp, 16);
  const skBytes = utf8Encode(sk);
  const plainRespPkt = sealRecord(RecType.AUTH_RESP, keys.sid, 0n, skBytes, "ws-dir:a2c", respPayload, SEC_VER_ALG);
  assert.equal(sess.handleResp(sk, "ws-dir:a2c", "ws-dir", plainRespPkt), false);
  const encRespPkt = sealRecord(RecType.AUTH_RESP, keys.sid, 0n, skBytes, "ws-dir:a2c", respPayload, SEC_VER_ALG_AEAD);
  assert.equal(sess.handleResp(sk, "ws-dir:a2c", "ws-dir", encRespPkt), true);

  const a2cPkt = sealRecordAead(RecType.DATA_CTRL, keys.sid, 1n, keys.kA2c, "ws-dir:a2c", utf8Encode('{"ok":true}'));
  const u1 = sess.unwrapData("ws-dir:a2c", a2cPkt);
  assert.equal(u1.ok, true);
  assert.equal(Buffer.from(u1.payload).toString("utf8"), '{"ok":true}');
  // Replay rejected
  assert.equal(sess.unwrapData("ws-dir:a2c", a2cPkt).ok, false);
  // 0-byte AEAD DATA_FRAME
  const emptyFramePkt = sealRecordAead(RecType.DATA_FRAME, keys.sid, 2n, keys.kA2c, "ws-dir:a2c", new Uint8Array(0));
  const u2 = sess.unwrapData("ws-dir:a2c", emptyFramePkt);
  assert.equal(u2.ok, true);
  assert.equal(u2.flags, RecType.DATA_FRAME);
  assert.equal(u2.payload.byteLength, 0);
  // Mismatched ver_alg (0x11 and unknown 0x13) report verMismatch
  const badVer11 = emptyFramePkt.slice();
  badVer11[2] = SEC_VER_ALG;
  assert.equal(sess.unwrapData("ws-dir:a2c", badVer11).verMismatch, true);
  const badVer13 = emptyFramePkt.slice();
  badVer13[2] = 0x13;
  assert.equal(sess.unwrapData("ws-dir:a2c", badVer13).verMismatch, true);
  // reset() preserves encrypt=true
  sess.reset();
  assert.equal(sess.encrypt, true);
  assert.equal(sess.expectedVerAlg, SEC_VER_ALG_AEAD);

  // MQTT encrypted status / LWT (flags=0x06)
  const topic = "opslet/n1/status";
  const statusJson = '{"node_id":"n1","online":true}';
  const statusPkt = sealMqttStatus(sk, topic, statusJson);
  assert.equal(statusPkt[2], SEC_VER_ALG_AEAD);
  assert.equal(statusPkt[3], RecType.STATUS);
  const statusPlain = openMqttStatus(sk, topic, statusPkt);
  assert.ok(statusPlain !== null && Buffer.from(statusPlain).toString("utf8") === statusJson);
  assert.equal(openMqttStatus(sk, "opslet/n2/status", statusPkt), null);
  assert.equal(openMqttStatus(sk, "", statusPkt), null);
  const badStatus = statusPkt.slice();
  badStatus[badStatus.length - 1] ^= 0x01;
  assert.equal(openMqttStatus(sk, topic, badStatus), null);
  assert.equal(openMqttStatus(sk, topic, statusPkt.subarray(0, SEC_OVERHEAD)), null);
  assert.throws(() => sealMqttStatus(sk, "", statusJson));
  assert.throws(() => sealMqttStatus(sk, topic, new Uint8Array(SEC_STATUS_MAX_SIZE - SEC_OVERHEAD + 1)));
});

test("SecSession keeps prev grace slot after active packet until PREV_GRACE_MS", () => {
  const sk = "rekey-grace-sk-0123456789";
  const skBytes = utf8Encode(sk);
  const channelId = "mqtt:opslet/node1/c/c-rekeytest0000000000000000";
  const aadCtrlDown = "mqtt:c2a:opslet/node1/c/c-rekeytest0000000000000000/ctrl/down";
  const aadCtrlUp = "mqtt:a2c:opslet/node1/c/c-rekeytest0000000000000000/ctrl/up";
  const aadStreamUp = "mqtt:a2c:opslet/node1/c/c-rekeytest0000000000000000/stream/up";

  const origNow = globalThis.performance.now.bind(globalThis.performance);
  let fakeNow = 100_000;
  globalThis.performance.now = () => fakeNow;
  try {
    for (const encrypt of [false, true]) {
      const verAlg = encrypt ? SEC_VER_ALG_AEAD : SEC_VER_ALG;
      const sealA2c = (
        recType: RecType,
        sid: bigint,
        seq: bigint,
        kA2c: Uint8Array,
        aad: string,
        payload: Uint8Array,
      ): Uint8Array =>
        encrypt
          ? sealRecordAead(recType, sid, seq, kA2c, aad, payload)
          : sealRecord(recType, sid, seq, kA2c, aad, payload, SEC_VER_ALG);

      const completeHandshake = (
        sess: SecSession,
        respSeed: number,
      ): ReturnType<typeof deriveSessionKeys> => {
        const initPkt = sess.buildInit(sk, aadCtrlDown, "node1");
        const initRec = peekRecord(initPkt);
        assert.ok(initRec);
        const nonceInit = initRec.payload.subarray(0, 16);
        const nonceResp = new Uint8Array(16).fill(respSeed);
        const keys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, encrypt);
        const respPayload = new Uint8Array(32);
        respPayload.set(nonceInit, 0);
        respPayload.set(nonceResp, 16);
        const respPkt = sealRecord(
          RecType.AUTH_RESP,
          keys.sid,
          0n,
          skBytes,
          aadCtrlUp,
          respPayload,
          verAlg,
        );
        assert.equal(sess.handleResp(sk, aadCtrlUp, channelId, respPkt), true);
        return keys;
      };

      fakeNow = 100_000;
      const sess = new SecSession({ encrypt });
      const k1 = completeHandshake(sess, 0x11);

      const s1Seq1 = sealA2c(RecType.DATA_FRAME, k1.sid, 1n, k1.kA2c, aadStreamUp, utf8Encode("s1-f1"));
      const u1 = sess.unwrapData(aadStreamUp, s1Seq1);
      assert.equal(u1.ok, true);
      assert.equal(Buffer.from(u1.payload).toString("utf8"), "s1-f1");

      // Rekey at fakeNow=101_000 -> k1 enters prev grace slot (expires at 116_000)
      fakeNow = 101_000;
      const k2 = completeHandshake(sess, 0x22);
      assert.ok(k2.sid !== k1.sid);

      const prevSlot = (
        sess as unknown as { prev: { kC2a: Uint8Array; kA2c: Uint8Array } | null }
      ).prev;
      assert.ok(prevSlot !== null);
      const prevKC2a = prevSlot.kC2a;
      const prevKA2c = prevSlot.kA2c;
      assert.ok(prevKC2a.some((b) => b !== 0) && prevKA2c.some((b) => b !== 0));

      // Active sid packet arrives first on ctrl/up (e.g. rekey sys.ping response)
      const s2Seq1 = sealA2c(RecType.DATA_CTRL, k2.sid, 1n, k2.kA2c, aadCtrlUp, utf8Encode('{"ok":true}'));
      const u2 = sess.unwrapData(aadCtrlUp, s2Seq1);
      assert.equal(u2.ok, true);
      assert.equal(Buffer.from(u2.payload).toString("utf8"), '{"ok":true}');

      // In-flight prev sid packet arriving on stream/up within grace window must still unwrap
      fakeNow = 115_999;
      const s1Seq2 = sealA2c(RecType.DATA_FRAME, k1.sid, 2n, k1.kA2c, aadStreamUp, utf8Encode("s1-f2"));
      const u3 = sess.unwrapData(aadStreamUp, s1Seq2);
      assert.equal(u3.ok, true);
      assert.equal(u3.flags, RecType.DATA_FRAME);
      assert.equal(Buffer.from(u3.payload).toString("utf8"), "s1-f2");

      // Replay protection holds independently on both active and prev slots
      assert.equal(sess.unwrapData(aadCtrlUp, s2Seq1).ok, false);
      assert.equal(sess.unwrapData(aadStreamUp, s1Seq1).ok, false);
      assert.equal(sess.unwrapData(aadStreamUp, s1Seq2).ok, false);

      // Interleaved active and prev packets continue working before expiry
      const s2Seq2 = sealA2c(RecType.DATA_CTRL, k2.sid, 2n, k2.kA2c, aadCtrlUp, utf8Encode('{"n":2}'));
      assert.equal(sess.unwrapData(aadCtrlUp, s2Seq2).ok, true);
      const s1Seq3 = sealA2c(RecType.DATA_FRAME, k1.sid, 3n, k1.kA2c, aadStreamUp, utf8Encode("s1-f3"));
      assert.equal(sess.unwrapData(aadStreamUp, s1Seq3).ok, true);

      // Once PREV_GRACE_MS expires, prev is rejected and its keys are zeroed
      fakeNow = 116_000;
      const s1Seq4 = sealA2c(RecType.DATA_FRAME, k1.sid, 4n, k1.kA2c, aadStreamUp, utf8Encode("s1-f4"));
      assert.equal(sess.unwrapData(aadStreamUp, s1Seq4).ok, false);
      assert.equal((sess as unknown as { prev: unknown }).prev, null);
      assert.equal(prevKC2a.every((b) => b === 0), true);
      assert.equal(prevKA2c.every((b) => b === 0), true);

      // Active session continues working after prev expiry
      const s2Seq3 = sealA2c(RecType.DATA_CTRL, k2.sid, 3n, k2.kA2c, aadCtrlUp, utf8Encode('{"n":3}'));
      assert.equal(sess.unwrapData(aadCtrlUp, s2Seq3).ok, true);
    }
  } finally {
    globalThis.performance.now = origNow;
  }
});

test("sec.ts zeroizes handleResp sid-mismatch keys, hsNonceInit transitions, and HMAC/HKDF intermediates", () => {
  const sk = "zeroize-test-sk-0123456789abcdef";
  const skBytes = utf8Encode(sk);
  const channelId = "mqtt:opslet/node1/c/c-zeroizetest00000000000000";
  const aadDown = "mqtt:c2a:opslet/node1/c/c-zeroizetest00000000000000/ctrl/down";
  const aadUp = "mqtt:a2c:opslet/node1/c/c-zeroizetest00000000000000/ctrl/up";

  const origFill = Uint8Array.prototype.fill;
  const captureZeroWipes = <T>(fn: () => T): { result: T; wiped: Map<number, string[]> } => {
    const wiped = new Map<number, string[]>();
    Uint8Array.prototype.fill = function (
      this: Uint8Array,
      value: number,
      start?: number,
      end?: number,
    ): Uint8Array {
      if (value === 0 && start === undefined && end === undefined && this.byteLength > 0) {
        const list = wiped.get(this.byteLength) ?? [];
        list.push(bytesToHex(this));
        wiped.set(this.byteLength, list);
      }
      return origFill.call(this, value, start, end);
    };
    try {
      return { result: fn(), wiped };
    } finally {
      Uint8Array.prototype.fill = origFill;
    }
  };

  // 1) handleResp() wipes freshly derived kC2a/kA2c when rec.sid does not match derived sid
  const sessMismatch = new SecSession({ encrypt: true });
  const initPkt = sessMismatch.buildInit(sk, aadDown, "node1");
  const initRec = peekRecord(initPkt);
  assert.ok(initRec);
  const nonceInit = initRec.payload.subarray(0, 16);
  const nonceResp = new Uint8Array(16).fill(0x5a);
  const expectedKeys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, true);
  const wrongSid = expectedKeys.sid === 1n ? 2n : expectedKeys.sid + 1n;
  const respPayload = new Uint8Array(32);
  respPayload.set(nonceInit, 0);
  respPayload.set(nonceResp, 16);
  const badSidResp = sealRecord(
    RecType.AUTH_RESP,
    wrongSid,
    0n,
    skBytes,
    aadUp,
    respPayload,
    SEC_VER_ALG_AEAD,
  );
  const mismatchRun = captureZeroWipes(() =>
    sessMismatch.handleResp(sk, aadUp, channelId, badSidResp),
  );
  assert.equal(mismatchRun.result, false);
  assert.equal(sessMismatch.isReady, false);
  assert.equal(sessMismatch.isHandshakeInFlight, true);
  const wiped32 = mismatchRun.wiped.get(32) ?? [];
  assert.ok(wiped32.includes(bytesToHex(expectedKeys.kC2a)));
  assert.ok(wiped32.includes(bytesToHex(expectedKeys.kA2c)));
  sessMismatch.reset();

  // 2) hsNonceInit is zeroed on overwrite (buildInit), cancelHandshake(), timeout, and completion
  const origNowDesc = Object.getOwnPropertyDescriptor(globalThis.performance, "now");
  let fakeNow = 200_000;
  Object.defineProperty(globalThis.performance, "now", {
    value: () => fakeNow,
    configurable: true,
    writable: true,
  });
  try {
    const sess = new SecSession();
    const readHsNonce = (): Uint8Array =>
      (sess as unknown as { hsNonceInit: Uint8Array }).hsNonceInit;

    sess.buildInit(sk, aadDown, "node1");
    const n1 = readHsNonce();
    assert.equal(n1.byteLength, 16);
    assert.ok(n1.some((b) => b !== 0));

    // Overwrite on second buildInit
    sess.buildInit(sk, aadDown, "node1");
    assert.equal(n1.every((b) => b === 0), true);
    const n2 = readHsNonce();
    assert.ok(n2 !== n1);
    assert.ok(n2.some((b) => b !== 0));

    // Explicit cancelHandshake()
    sess.cancelHandshake();
    assert.equal(n2.every((b) => b === 0), true);
    assert.equal(sess.isHandshakeInFlight, false);

    // Timeout expiry in isHandshakeInFlight getter
    sess.buildInit(sk, aadDown, "node1");
    const n3 = readHsNonce();
    assert.ok(n3.some((b) => b !== 0));
    fakeNow += HANDSHAKE_TIMEOUT_MS;
    assert.equal(sess.isHandshakeInFlight, false);
    assert.equal(n3.every((b) => b === 0), true);

    // Completion in handleResp()
    const okInit = sess.buildInit(sk, aadDown, "node1");
    const n4 = readHsNonce();
    assert.ok(n4.some((b) => b !== 0));
    const okInitRec = peekRecord(okInit);
    assert.ok(okInitRec);
    const okNonceInit = okInitRec.payload.subarray(0, 16);
    const okNonceResp = new Uint8Array(16).fill(0x7c);
    const okKeys = deriveSessionKeys(sk, okNonceInit, okNonceResp, channelId, false);
    const okRespPayload = new Uint8Array(32);
    okRespPayload.set(okNonceInit, 0);
    okRespPayload.set(okNonceResp, 16);
    const okRespPkt = sealRecord(
      RecType.AUTH_RESP,
      okKeys.sid,
      0n,
      skBytes,
      aadUp,
      okRespPayload,
      SEC_VER_ALG,
    );
    assert.equal(sess.handleResp(sk, aadUp, channelId, okRespPkt), true);
    assert.equal(sess.isHandshakeInFlight, false);
    assert.equal(n4.every((b) => b === 0), true);
    sess.reset();
  } finally {
    if (origNowDesc) {
      Object.defineProperty(globalThis.performance, "now", origNowDesc);
    } else {
      delete (globalThis.performance as { now?: unknown }).now;
    }
  }

  // 3) hmacSha256 & hkdfExpand preserve caller inputs, match node:crypto, and wipe intermediates
  const shortKey = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const shortKeyCopy = shortKey.slice();
  const longKey = new Uint8Array(100).map((_, i) => (i * 13 + 7) & 0xff);
  const longKeyCopy = longKey.slice();
  const msg = utf8Encode("zeroize-hmac-message");
  const msgCopy = msg.slice();

  const hmacShort = captureZeroWipes(() => hmacSha256(shortKey, msg));
  assert.equal(
    bytesToHex(hmacShort.result),
    crypto.createHmac("sha256", shortKeyCopy).update(msgCopy).digest("hex"),
  );
  assert.deepEqual(shortKey, shortKeyCopy);
  assert.deepEqual(msg, msgCopy);
  assert.ok((hmacShort.wiped.get(64)?.length ?? 0) >= 3);
  assert.ok((hmacShort.wiped.get(32)?.length ?? 0) >= 1);

  const hmacLong = captureZeroWipes(() => hmacSha256(longKey, msg));
  assert.equal(
    bytesToHex(hmacLong.result),
    crypto.createHmac("sha256", longKeyCopy).update(msgCopy).digest("hex"),
  );
  assert.deepEqual(longKey, longKeyCopy);
  assert.ok((hmacLong.wiped.get(32)?.length ?? 0) >= 2);

  assert.equal(
    bytesToHex(hmacSha256("string-key", "string-msg")),
    crypto.createHmac("sha256", "string-key").update("string-msg").digest("hex"),
  );

  const prk = new Uint8Array(32).map((_, i) => (i + 1) & 0xff);
  const prkCopy = prk.slice();
  const info = utf8Encode("opslet-hkdf-info-v1");
  const infoCopy = info.slice();
  const hkdfRun = captureZeroWipes(() => hkdfExpand(prk, info, 72));
  assert.deepEqual(prk, prkCopy);
  assert.deepEqual(info, infoCopy);
  // Parity check against manual RFC 5869 blocks using node:crypto
  const t1 = crypto.createHmac("sha256", prkCopy).update(Buffer.concat([infoCopy, Buffer.from([1])])).digest();
  const t2 = crypto.createHmac("sha256", prkCopy).update(Buffer.concat([t1, infoCopy, Buffer.from([2])])).digest();
  const t3 = crypto.createHmac("sha256", prkCopy).update(Buffer.concat([t2, infoCopy, Buffer.from([3])])).digest();
  const expectedOkm = Buffer.concat([t1, t2, t3]).subarray(0, 72);
  assert.equal(bytesToHex(hkdfRun.result), bytesToHex(expectedOkm));
  const hkdfWiped32 = hkdfRun.wiped.get(32) ?? [];
  assert.ok(hkdfWiped32.includes(bytesToHex(t1)));
  assert.ok(hkdfWiped32.includes(bytesToHex(t2)));
  assert.ok(hkdfWiped32.includes(bytesToHex(t3)));
  assert.equal(hkdfExpand(prk, info, 0).byteLength, 0);
});

test("crypto layer fail-closed edge cases (handleResp timeout, peekRecord STATUS, inactive unwrapData verMismatch, ChaCha20Stream wipe)", () => {
  const sk = "crypto-edge-sk-0123456789";
  const skBytes = utf8Encode(sk);
  const channelId = "ws-dir";
  const aadC2a = "ws-dir:c2a";
  const aadA2c = "ws-dir:a2c";

  const origNow = globalThis.performance.now.bind(globalThis.performance);
  let fakeNow = 200_000;
  globalThis.performance.now = () => fakeNow;
  try {
    const buildRespForInit = (
      initPkt: Uint8Array,
      encrypt: boolean,
    ): Uint8Array => {
      const initRec = peekRecord(initPkt);
      assert.ok(initRec);
      const nonceInit = initRec.payload.subarray(0, 16);
      const nonceResp = new Uint8Array(16).fill(0x7b);
      const keys = deriveSessionKeys(sk, nonceInit, nonceResp, channelId, encrypt);
      const respPayload = new Uint8Array(32);
      respPayload.set(nonceInit, 0);
      respPayload.set(nonceResp, 16);
      return sealRecord(
        RecType.AUTH_RESP,
        keys.sid,
        0n,
        skBytes,
        aadA2c,
        respPayload,
        encrypt ? SEC_VER_ALG_AEAD : SEC_VER_ALG,
      );
    };

    // 1. Direct handleResp() after HANDSHAKE_TIMEOUT_MS must reject without prior isHandshakeInFlight poll
    fakeNow = 200_000;
    const expiredSess = new SecSession({ encrypt: true });
    const initExpired = expiredSess.buildInit(sk, aadC2a, "");
    const expiredResp = buildRespForInit(initExpired, true);
    fakeNow = 200_000 + HANDSHAKE_TIMEOUT_MS;
    assert.equal(expiredSess.handleResp(sk, aadA2c, channelId, expiredResp), false);
    assert.equal(expiredSess.isReady, false);
    assert.equal(expiredSess.isHandshakeInFlight, false);

    // Response arriving just before HANDSHAKE_TIMEOUT_MS is still accepted
    fakeNow = 300_000;
    const validSess = new SecSession({ encrypt: true });
    const initValid = validSess.buildInit(sk, aadC2a, "");
    const validResp = buildRespForInit(initValid, true);
    fakeNow = 300_000 + HANDSHAKE_TIMEOUT_MS - 1;
    assert.equal(validSess.handleResp(sk, aadA2c, channelId, validResp), true);
    assert.equal(validSess.isReady, true);
  } finally {
    globalThis.performance.now = origNow;
  }

  // 2a. peekRecord() accepts AEAD RecType.STATUS (0x06), rejects plaintext STATUS and out-of-range flags
  const statusPkt = sealMqttStatus(sk, "opslet/n1/status", '{"online":true}');
  const peekedStatus = peekRecord(statusPkt);
  assert.ok(peekedStatus !== null);
  assert.equal(peekedStatus.verAlg, SEC_VER_ALG_AEAD);
  assert.equal(peekedStatus.flags, RecType.STATUS);
  const plainStatusPkt = statusPkt.slice();
  plainStatusPkt[2] = SEC_VER_ALG;
  assert.equal(peekRecord(plainStatusPkt), null);
  const badFlagPkt = statusPkt.slice();
  badFlagPkt[3] = 0x07;
  assert.equal(peekRecord(badFlagPkt), null);

  // 2b. Inactive unwrapData() reports verMismatch for mismatched data packets, and ignores malformed headers
  const dummyKey = new Uint8Array(32).fill(0x33);
  const plainDataPkt = sealRecord(RecType.DATA_CTRL, 42n, 1n, dummyKey, aadA2c, utf8Encode("{}"), SEC_VER_ALG);
  const aeadDataPkt = sealRecordAead(RecType.DATA_FRAME, 42n, 1n, dummyKey, aadA2c, utf8Encode("x"));
  const unknownVerDataPkt = plainDataPkt.slice();
  unknownVerDataPkt[2] = 0x13;

  const inactiveEnc = new SecSession({ encrypt: true });
  assert.deepEqual(inactiveEnc.unwrapData(aadA2c, plainDataPkt), {
    ok: false,
    verMismatch: true,
    flags: RecType.DATA_CTRL,
    payload: new Uint8Array(0),
  });
  assert.equal(inactiveEnc.unwrapData(aadA2c, unknownVerDataPkt).verMismatch, true);
  // Matching ver_alg on inactive session returns plain failure without verMismatch
  const inactiveMatch = inactiveEnc.unwrapData(aadA2c, aeadDataPkt);
  assert.equal(inactiveMatch.ok, false);
  assert.equal(inactiveMatch.verMismatch, undefined);

  const inactivePlain = new SecSession({ encrypt: false });
  assert.equal(inactivePlain.unwrapData(aadA2c, aeadDataPkt).verMismatch, true);
  assert.equal(inactivePlain.unwrapData(aadA2c, plainDataPkt).verMismatch, undefined);

  // Malformed "OS" packets (non-data flags, zero sid, zero seq) must not falsely report verMismatch
  assert.equal(inactivePlain.unwrapData(aadA2c, statusPkt).verMismatch, undefined);
  const zeroSidPkt = plainDataPkt.slice();
  zeroSidPkt.fill(0, 4, 12);
  assert.equal(inactiveEnc.unwrapData(aadA2c, zeroSidPkt).verMismatch, undefined);
  const zeroSeqPkt = plainDataPkt.slice();
  zeroSeqPkt.fill(0, 12, 20);
  assert.equal(inactiveEnc.unwrapData(aadA2c, zeroSeqPkt).verMismatch, undefined);

  // 3. ChaCha20Stream.wipe() enforces fail-closed on subsequent process() calls
  const stream = new ChaCha20Stream(new Uint8Array(32).fill(1), new Uint8Array(12).fill(2), 0);
  assert.equal(stream.process(new Uint8Array(8)).byteLength, 8);
  stream.wipe();
  assert.throws(() => stream.process(new Uint8Array(1)), /wiped/);
  assert.throws(() => stream.process(new Uint8Array(0)), /wiped/);
  // Idempotent wipe stays fail-closed
  stream.wipe();
  assert.throws(() => stream.process(new Uint8Array(4)), /wiped/);
});
