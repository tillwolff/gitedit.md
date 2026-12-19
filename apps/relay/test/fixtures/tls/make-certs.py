#!/usr/bin/env python3
"""Writes the TEST-ONLY certificates for the relay's TLS tests (D-60). Run once; the output is committed so the tests
are deterministic. Needs `pip install cryptography`. The private keys here protect nothing: they only sign test
certificates for the made-up `.test` names, trusted by no one but these tests.

- ca.pem: the test root (valid 2026-2126)
- valid.pem/valid.key: valid.test and git.test, from the test root
- expired.pem/expired.key: expired.test, from the test root, valid only in 2001
- wronghost.pem/wronghost.key: other.test, served for wronghost.test
- selfsigned.pem/selfsigned.key: selfsigned.test, signed by itself
"""
import datetime as dt
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

HERE = Path(__file__).parent
UTC = dt.timezone.utc
LONG = (dt.datetime(2026, 1, 1, tzinfo=UTC), dt.datetime(2126, 1, 1, tzinfo=UTC))


def key():
    return ec.generate_private_key(ec.SECP256R1())


def name(cn):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


def write(stem, cert, k=None):
    (HERE / f"{stem}.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    if k is not None:
        (HERE / f"{stem}.key").write_bytes(
            k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
        )


def leaf(cn, sans, issuer_name, issuer_key, validity, self_key=None):
    k = self_key or key()
    b = (
        x509.CertificateBuilder()
        .subject_name(name(cn))
        .issuer_name(issuer_name)
        .public_key(k.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(validity[0])
        .not_valid_after(validity[1])
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(s) for s in sans]), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
    )
    return b.sign(issuer_key if self_key is None else k, hashes.SHA256()), k


ca_key = key()
ca = (
    x509.CertificateBuilder()
    .subject_name(name("GitEdit.md relay tests root (TEST ONLY)"))
    .issuer_name(name("GitEdit.md relay tests root (TEST ONLY)"))
    .public_key(ca_key.public_key())
    .serial_number(x509.random_serial_number())
    .not_valid_before(LONG[0])
    .not_valid_after(LONG[1])
    .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
    .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), critical=True)
    .add_extension(x509.SubjectKeyIdentifier.from_public_key(ca_key.public_key()), critical=False)
    .sign(ca_key, hashes.SHA256())
)
write("ca", ca)
write("valid", *leaf("valid.test", ["valid.test", "git.test"], ca.subject, ca_key, LONG))
write("expired", *leaf("expired.test", ["expired.test"], ca.subject, ca_key, (dt.datetime(2001, 1, 1, tzinfo=UTC), dt.datetime(2001, 12, 31, tzinfo=UTC))))
write("wronghost", *leaf("other.test", ["other.test"], ca.subject, ca_key, LONG))
sk = key()
write("selfsigned", *leaf("selfsigned.test", ["selfsigned.test"], name("selfsigned.test"), None, LONG, self_key=sk))
