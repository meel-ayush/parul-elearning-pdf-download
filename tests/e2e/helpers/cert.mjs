import crypto from "node:crypto";

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(buf) {
  let b = buf;
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTag(0x02, b);
}

function derOid(parts) {
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i];
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function formatUtcTime(date) {
  const pad = n => String(n).padStart(2, "0");
  return (
    String(date.getUTCFullYear()).slice(-2) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    "Z"
  );
}

export function generateSelfSignedCert(dnsNames) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });

  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });

  const sha256WithRsaOid = derSeq([
    derOid([1, 2, 840, 113549, 1, 1, 11]),
    Buffer.from([0x05, 0x00]),
  ]);

  const commonName = derSeq([
    derSet([
      derSeq([
        derOid([2, 5, 4, 3]),
        derTag(0x0c, Buffer.from(dnsNames[0], "utf8")),
      ]),
    ]),
  ]);

  const now = new Date();
  const notBefore = new Date(now.getTime() - 86400_000);
  const notAfter = new Date(now.getTime() + 30 * 86400_000);
  const validity = derSeq([
    derTag(0x17, Buffer.from(formatUtcTime(notBefore), "ascii")),
    derTag(0x17, Buffer.from(formatUtcTime(notAfter), "ascii")),
  ]);

  const sanEntries = dnsNames.map(d => derTag(0x82, Buffer.from(d, "ascii")));
  const sanExt = derSeq([
    derOid([2, 5, 29, 17]),
    derTag(0x04, derSeq(sanEntries)),
  ]);
  const extensions = derTag(0xa3, derSeq([sanExt]));

  const serial = crypto.randomBytes(8);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const tbs = derSeq([
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(serial),
    sha256WithRsaOid,
    commonName,
    validity,
    commonName,
    spkiDer,
    extensions,
  ]);

  const signer = crypto.createSign("SHA256");
  signer.update(tbs);
  const sig = signer.sign(privateKey);

  const certDer = derSeq([tbs, sha256WithRsaOid, derBitString(sig)]);
  const b64 = certDer.toString("base64").match(/.{1,64}/g).join("\n");
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return { keyPem, certPem };
}
