"""Pair the dedicated desktop loopback server. Called under the local bridge lock."""
import argparse
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from urllib.parse import parse_qs, urlencode, urlsplit

parser = argparse.ArgumentParser()
parser.add_argument("--grant", required=True, choices=["read-only", "full-access"])
grant = parser.parse_args().grant
origin = "http://127.0.0.1:3773"
state = Path("/home/rakazo/.rakazo-t3")
os.environ["T3CODE_HOME"] = str(state)
os.environ.pop("RAKAZO_COMPUTER_CONTROL_TOKEN", None)
os.umask(0o077)



def post(route, data, session=None, form=False):
    headers = {"Origin": origin, "Content-Type": "application/json"}
    if session:
        headers["Authorization"] = "Bearer " + session
    if form:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    conn = http.client.HTTPConnection("127.0.0.1", 3773, timeout=10)
    conn.request("POST", "/oauth/mcp/" + route,
                 urlencode(data) if form else json.dumps(data), headers)
    response = conn.getresponse()
    if response.status not in (200, 201):
        raise SystemExit(f"T3 {route} failed ({response.status})")
    return json.load(response)


# No listener: the owner decision returns the redirect URI in its JSON response.
uri = "http://127.0.0.1:3773/mcp/callback"
client = post("register", dict(client_name="Dedicated computer MCP", redirect_uris=[uri],
                               token_endpoint_auth_method="none"))
verifier = secrets.token_urlsafe(40)
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
auth = dict(response_type="code", client_id=client["client_id"], redirect_uri=uri,
            code_challenge=challenge, code_challenge_method="S256",
            state=secrets.token_urlsafe(24), resource=origin + "/mcp")
session = subprocess.check_output(
    ["/opt/t3/t3", "auth", "session", "issue", "--token-only", "--ttl", "2m",
     "--label", "Dedicated computer pairing"], text=True
).strip()
approval = post("approval", auth, session)
if grant not in approval.get("oneClickAccess", []):
    raise SystemExit("The T3 server does not permit the requested grant.")
decision = {"_tag": "browser-session", "access": grant, "csrfToken": approval["csrfToken"]}
redirect = post("decision", dict(authorization=auth, decision=decision), session)["redirectTo"]
query = parse_qs(urlsplit(redirect).query)
if not redirect.startswith(uri + "?") or query.get("state") != [auth["state"]]:
    raise SystemExit("Unexpected T3 redirect")
result = post("token", dict(client_id=client["client_id"], code=query["code"][0],
                           code_verifier=verifier, resource=auth["resource"],
                           redirect_uri=uri, grant_type="authorization_code"), form=True)
with tempfile.NamedTemporaryFile(dir=state, mode="w", delete=False) as out:
    out.write(result["access_token"])
os.replace(out.name, state / ("mcp-" + grant + ".token"))
print("MCP grant valid for", result["expires_in"], "seconds")
