# /// script
# requires-python = ">=3.11"
# dependencies = ["moto[s3]==5.1.17", "flask==3.1.2", "flask-cors==6.0.1"]
# ///
"""Private, disposable S3 protocol fixture. No cloud accounts or login files."""
import argparse
import logging
import os
from pathlib import Path
import subprocess
import tempfile
import threading

for key in list(os.environ):
    if key.startswith(("AWS_", "BOTO_")):
        del os.environ[key]
os.environ.update(
    AWS_CONFIG_FILE=os.devnull, AWS_SHARED_CREDENTIALS_FILE=os.devnull, BOTO_CONFIG=os.devnull,
    AWS_EC2_METADATA_DISABLED="true", NO_PROXY="127.0.0.1", AWS_DEFAULT_REGION="us-east-1",
    AWS_ACCESS_KEY_ID="test", AWS_SECRET_ACCESS_KEY="test",
)

import boto3
from moto.server import create_backend_app
from werkzeug.serving import make_server
from werkzeug.wrappers import Response

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--homelab-replica", type=Path, help="Also run the isolated Linux helper on homelab")
args = parser.parse_args()
logging.disable(logging.CRITICAL)
backend = create_backend_app("s3")


def serve(env, start):
    # Inject failures on the server side. In particular, the native client
    # has no way to tell whether a failed pointer PUT actually committed.
    put = env["REQUEST_METHOD"] == "PUT"
    current = env["PATH_INFO"].endswith("/pfs-current-v1")
    large = int(env.get("CONTENT_LENGTH") or 0) >= 1024 * 1024
    if (control / "offline").exists() or (put and large and (control / "interrupt").exists()):
        return Response(status=503)(env, start)
    if put and large:
        with (control / "uploads").open("a") as stream:
            print(env["PATH_INFO"], file=stream)
    if put and current:
        assert env.get("HTTP_IF_MATCH") or env.get("HTTP_IF_NONE_MATCH") == "*"
        if (control / "lose").exists():
            result = Response.from_app(backend, env)
            assert result.status_code < 300
            (control / "lose").unlink()
            return Response(status=503)(env, start)
    return backend(env, start)


with tempfile.TemporaryDirectory(prefix="weave-shared-") as root:
    control = Path(root)
    with make_server("127.0.0.1", 0, serve, threaded=True) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            address = f"127.0.0.1:{server.server_port}"
            client = boto3.client("s3", endpoint_url=f"http://{address}")
            client.create_bucket(Bucket="weave-shared")
            command = ["node", "dist/shared.test.mjs", address, root]
            if args.homelab_replica:
                command.append(str(args.homelab_replica.resolve(strict=True)))
            subprocess.run(command, cwd=Path(__file__).parent, check=True)
            # Include unreferenced objects left behind by interrupted requests.
            checked = 0
            for page in client.get_paginator("list_objects_v2").paginate(Bucket="weave-shared"):
                for item in page.get("Contents", []):
                    with client.get_object(Bucket="weave-shared", Key=item["Key"])["Body"] as body:
                        content = body.read()
                        assert b"machine-only-wve293-" not in content
                        assert b"local-host-setup" not in content
                    checked += 1
            assert checked
            print(f"Inspected {checked} objects including abandoned uploads. No local-only markers.")
        finally:
            server.shutdown()
