"""Write a new standalone login secret to a pipe for Google Secret Manager."""
import getpass
import hashlib
import json
import secrets
import sys


def main():
    if sys.stdout.isatty():
        sys.exit("Pipe this command into gcloud secrets versions add --data-file=-.")
    password = getpass.getpass("New assessment password: ")
    if not password or getpass.getpass("Confirm password: ") != password:
        sys.exit("Enter the same nonempty password twice.")
    salt = secrets.token_bytes(16)
    verifier = hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=1, maxmem=64*1024*1024)
    json.dump({"salt": salt.hex(), "verifier": verifier.hex(), "signing_key": secrets.token_hex(32)}, sys.stdout)


if __name__ == "__main__":
    main()
