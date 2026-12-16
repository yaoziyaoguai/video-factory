"""Frame 工作区备份分块 CMS 流编解码器（仅依赖标准库与系统 openssl）。"""

import argparse
import hashlib
import hmac
import os
import signal
import struct
import subprocess
import sys

MAGIC = b"FRAME-CMS-1\n"
CHUNK_BYTES = 8 * 1024 * 1024
MAX_CHUNK_CMS = CHUNK_BYTES + 64 * 1024
MAX_TRAILER_CMS = 64 * 1024

RECORDS_DOMAIN = b"FRAME-CMS-1:records\n"
TRAILER_DOMAIN = b"FRAME-CMS-1:trailer\n"

U32 = struct.Struct(">I")
HASH_END = struct.Struct(">IQQ")
# 固定宽度尾部：20B 独立域标识 + 块数 + 密文记录总字节数 + 明文总字节数 + 32B SHA-256。
TRAILER = struct.Struct(">20sQQQ32s")


def read_exact(stream, size: int) -> bytes:
    data = stream.read(size)
    if len(data) != size:
        raise ValueError("备份归档提前截断")
    return data


def iter_records(stream):
    while True:
        len_be4 = read_exact(stream, 4)
        (length,) = U32.unpack(len_be4)
        if length == 0:
            return
        if length > MAX_CHUNK_CMS:
            raise ValueError(f"数据块密文长度超限: {length}")
        yield len_be4, read_exact(stream, length)


def run_cms(args: list[str], data: bytes) -> bytes:
    return subprocess.run(
        ["openssl", "cms", "-binary", *args],
        input=data,
        stdout=subprocess.PIPE,
        check=True,
    ).stdout


def encrypt_der(cert: str, data: bytes) -> bytes:
    # 去掉 -stream 以生成定长 DER，避免单对象大流占用过多内存。
    return run_cms(["-encrypt", "-aes-256-gcm", "-outform", "DER", "-recip", cert], data)


def decrypt_der(cert: str, key: str, data: bytes) -> bytes:
    return run_cms(["-decrypt", "-inform", "DER", "-recip", cert, "-inkey", key], data)


def finish_digest(hasher, chunks: int, records_bytes: int) -> bytes:
    hasher.update(HASH_END.pack(0, chunks, records_bytes))
    return hasher.digest()


def encode_stream(cert: str) -> None:
    inp, out = sys.stdin.buffer, sys.stdout.buffer
    hasher = hashlib.sha256(RECORDS_DOMAIN)
    chunks = records_bytes = plaintext_bytes = 0

    out.write(MAGIC)
    while chunk := inp.read(CHUNK_BYTES):
        plaintext_bytes += len(chunk)
        ct = encrypt_der(cert, chunk)
        del chunk
        ct_len = len(ct)
        if not 0 < ct_len <= MAX_CHUNK_CMS:
            raise ValueError(f"单块密文长度越界: {ct_len}")
        len_be4 = U32.pack(ct_len)
        hasher.update(len_be4)
        hasher.update(ct)
        out.write(len_be4)
        out.write(ct)
        del ct
        chunks += 1
        records_bytes += 4 + ct_len

    digest = finish_digest(hasher, chunks, records_bytes)
    trailer_ct = encrypt_der(
        cert,
        TRAILER.pack(TRAILER_DOMAIN, chunks, records_bytes, plaintext_bytes, digest),
    )
    if not 0 < len(trailer_ct) <= MAX_TRAILER_CMS:
        raise ValueError(f"尾部密文长度越界: {len(trailer_ct)}")
    out.write(U32.pack(0))
    out.write(U32.pack(len(trailer_ct)))
    out.write(trailer_ct)
    out.flush()


def decode_chunked(f, cert: str, key: str) -> None:
    if not f.seekable():
        raise ValueError("FRAME-CMS-1 解密需要可定位文件")

    # 第一遍：限长扫描密文序列并验证加密尾部，通过前不输出任何明文。
    hasher = hashlib.sha256(RECORDS_DOMAIN)
    chunks = records_bytes = 0
    for len_be4, ct in iter_records(f):
        hasher.update(len_be4)
        hasher.update(ct)
        chunks += 1
        records_bytes += 4 + len(ct)

    (trailer_len,) = U32.unpack(read_exact(f, 4))
    if not 0 < trailer_len <= MAX_TRAILER_CMS:
        raise ValueError(f"尾部密文长度越界: {trailer_len}")
    trailer_ct = read_exact(f, trailer_len)
    if f.read(1):
        raise ValueError("尾部记录后存在多余字节")

    expected_digest = finish_digest(hasher, chunks, records_bytes)
    trailer_plain = decrypt_der(cert, key, trailer_ct)
    del trailer_ct
    if len(trailer_plain) != TRAILER.size:
        raise ValueError("尾部元数据长度无效")
    domain, exp_chunks, exp_records_bytes, exp_plain_bytes, trailer_digest = TRAILER.unpack(trailer_plain)
    if (
        domain != TRAILER_DOMAIN
        or exp_chunks != chunks
        or exp_records_bytes != records_bytes
        or not hmac.compare_digest(trailer_digest, expected_digest)
    ):
        raise ValueError("尾部完整性校验失败")
    if (chunks == 0 and exp_plain_bytes != 0) or (
        chunks > 0 and not 0 < exp_plain_bytes <= chunks * CHUNK_BYTES
    ):
        raise ValueError("尾部明文长度越界")

    # 第二遍：回卷逐块 OpenSSL 认证解密后输出，并复核序列与明文总长。
    f.seek(len(MAGIC))
    out = sys.stdout.buffer
    p2_hasher = hashlib.sha256(RECORDS_DOMAIN)
    p2_chunks = p2_records_bytes = decoded_bytes = 0
    for len_be4, ct in iter_records(f):
        p2_hasher.update(len_be4)
        p2_hasher.update(ct)
        p2_chunks += 1
        p2_records_bytes += 4 + len(ct)
        if p2_chunks > exp_chunks:
            raise ValueError("第二遍扫描块数超出尾部声明")
        pt = decrypt_der(cert, key, ct)
        del ct
        if not 0 < len(pt) <= CHUNK_BYTES:
            raise ValueError(f"单块解密明文长度越界: {len(pt)}")
        decoded_bytes += len(pt)
        if decoded_bytes > exp_plain_bytes:
            raise ValueError("解密明文累计长度超出尾部声明")
        out.write(pt)
        out.flush()
        del pt

    if (
        p2_chunks != exp_chunks
        or p2_records_bytes != exp_records_bytes
        or decoded_bytes != exp_plain_bytes
        or not hmac.compare_digest(
            finish_digest(p2_hasher, p2_chunks, p2_records_bytes), expected_digest
        )
    ):
        raise ValueError("第二遍复核与尾部声明不一致")
    out.flush()


def decode_file(cert: str, key: str, archive: str) -> None:
    with open(archive, "rb") as f:
        header = f.read(len(MAGIC))
        if header == MAGIC:
            decode_chunked(f, cert, key)
            return
        if not header.startswith(b"\x30"):
            raise ValueError("不支持或损坏的备份归档头")
    sys.stdout.flush()
    sys.stderr.flush()
    os.execvp(
        "openssl",
        [
            "openssl",
            "cms",
            "-decrypt",
            "-binary",
            "-inform",
            "DER",
            "-in",
            archive,
            "-recip",
            cert,
            "-inkey",
            key,
        ],
    )


def main(argv: list[str] | None = None) -> int:
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    parser = argparse.ArgumentParser(prog="frame-backup-cms")
    sub = parser.add_subparsers(dest="mode", required=True)
    enc = sub.add_parser("encode")
    enc.add_argument("--cert", required=True)
    dec = sub.add_parser("decode")
    dec.add_argument("--cert", required=True)
    dec.add_argument("--key", required=True)
    dec.add_argument("--in", dest="archive", required=True)
    args = parser.parse_args(argv)

    try:
        if args.mode == "encode":
            encode_stream(args.cert)
        else:
            decode_file(args.cert, args.key, args.archive)
    except (ValueError, OSError, subprocess.CalledProcessError) as exc:
        sys.stderr.write(f"frame-backup-cms: {exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
