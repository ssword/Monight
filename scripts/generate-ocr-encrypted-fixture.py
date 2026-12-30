#!/usr/bin/env python3
"""Generate ocr/scanned-password-encrypted.pdf: the first page of ocr/scanned-statement.pdf (invented text)
encrypted with AES-256 and a user password, for the test that OCR reads the decrypted in-memory copy.

Run scripts/generate-ocr-fixtures.mjs first. Needs pypdf and cryptography."""

from pathlib import Path

from pypdf import PdfReader, PdfWriter

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "src-tauri/tests/fixtures/ocr"
PASSWORD = "monight-test-password"

writer = PdfWriter()
writer.add_page(PdfReader(FIXTURES / "scanned-statement.pdf").pages[0])
writer.encrypt(user_password=PASSWORD, owner_password=PASSWORD, algorithm="AES-256")
with open(FIXTURES / "scanned-password-encrypted.pdf", "wb") as output:
    writer.write(output)
print(f"Wrote {FIXTURES / 'scanned-password-encrypted.pdf'}")
