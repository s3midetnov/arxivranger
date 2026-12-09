import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import create_app, hash_token  # noqa: E402

CLIENT_ID = "test-client.apps.googleusercontent.com"
ORIGIN = "https://s3midetnov.github.io"
JSON = {"Content-Type": "application/json"}


def fake_verifier(credential: str, client_id: str) -> dict:
    """Stands in for google.oauth2.id_token.verify_oauth2_token."""
    if client_id != CLIENT_ID or credential == "expired" or credential == "wrong-aud" or credential == "garbage":
        raise ValueError("Token invalid")
    if credential == "unverified":
        return {"sub": "u-unv", "email": "x@x.com", "email_verified": False}
    sub = credential.removeprefix("good-")
    return {"sub": sub, "email": f"{sub}@example.com", "email_verified": True, "name": f"User {sub}", "picture": "https://example.com/a.png"}


@pytest.fixture
def client(tmp_path):
    app = create_app(verifier=fake_verifier, db_path=str(tmp_path / "t.db"), client_id=CLIENT_ID,
                     allowed_origins=[ORIGIN, "https://arxivranger.example"])
    return TestClient(app)


def login(client, cred="good-1"):
    return client.post("/api/auth/google", json={"credential": cred})


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def test_valid_token_returns_user_and_token_no_cookie(client):
    r = login(client)
    assert r.status_code == 200
    body = r.json()
    assert body["user"]["email"] == "1@example.com" and len(body["token"]) >= 40
    assert "set-cookie" not in r.headers


def test_token_not_in_database(client, tmp_path):
    import sqlite3
    token = login(client).json()["token"]
    con = sqlite3.connect(tmp_path / "t.db")
    hashes = [r[0] for r in con.execute("SELECT token_hash FROM sessions")]
    assert hashes == [hash_token(token)] and token not in hashes


def test_same_sub_twice_same_user(client, tmp_path):
    a, b = login(client).json(), login(client).json()
    assert a["user"]["id"] == b["user"]["id"] and a["token"] != b["token"]
    import sqlite3
    assert sqlite3.connect(tmp_path / "t.db").execute("SELECT COUNT(*) FROM users").fetchone()[0] == 1


def test_different_sub_different_user(client):
    assert login(client, "good-1").json()["user"]["id"] != login(client, "good-2").json()["user"]["id"]


@pytest.mark.parametrize("cred", ["expired", "wrong-aud", "garbage"])
def test_invalid_token_rejected(client, cred):
    assert login(client, cred).status_code == 401


def test_unverified_email_rejected(client):
    assert login(client, "unverified").status_code == 401


def test_me_with_and_without_session(client):
    assert client.get("/api/me").status_code == 401
    assert client.get("/api/me", headers=bearer("nope")).status_code == 401
    token = login(client).json()["token"]
    r = client.get("/api/me", headers=bearer(token))
    assert r.status_code == 200 and r.json()["email"] == "1@example.com"


def test_logout_invalidates_session(client):
    token = login(client).json()["token"]
    assert client.post("/api/auth/logout", headers={**bearer(token), **JSON}, json={}).status_code == 204
    assert client.get("/api/me", headers=bearer(token)).status_code == 401


def test_expired_session_rejected(client, tmp_path):
    import sqlite3
    token = login(client).json()["token"]
    past = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat(timespec="seconds")
    con = sqlite3.connect(tmp_path / "t.db"); con.execute("UPDATE sessions SET expires_at = ?", (past,)); con.commit()
    assert client.get("/api/me", headers=bearer(token)).status_code == 401


def test_sliding_expiry_extends_at_most_daily(client, tmp_path):
    import sqlite3
    token = login(client).json()["token"]
    con = sqlite3.connect(tmp_path / "t.db")
    exp = lambda: con.execute("SELECT expires_at FROM sessions").fetchone()[0]
    first = exp()
    client.get("/api/me", headers=bearer(token))
    assert exp() == first  # used within the same day: no write
    old = (datetime.now(timezone.utc) + timedelta(days=60)).isoformat(timespec="seconds")
    con.execute("UPDATE sessions SET expires_at = ?", (old,)); con.commit()
    client.get("/api/me", headers=bearer(token))
    assert datetime.fromisoformat(exp()) > datetime.now(timezone.utc) + timedelta(days=89)


def test_post_requires_json_content_type(client):
    r = client.post("/api/auth/google", content="credential=good-1", headers={"Content-Type": "application/x-www-form-urlencoded"})
    assert r.status_code == 415
    r = client.post("/api/auth/google", content="credential=good-1", headers={"Content-Type": "text/plain"})
    assert r.status_code == 415


def test_cors_exact_origins_no_credentials(client):
    pre = client.options("/api/me", headers={"Origin": ORIGIN, "Access-Control-Request-Method": "GET",
                                             "Access-Control-Request-Headers": "authorization"})
    assert pre.headers["access-control-allow-origin"] == ORIGIN
    assert "authorization" in pre.headers["access-control-allow-headers"].lower()
    assert "access-control-allow-credentials" not in pre.headers
    other = client.options("/api/me", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"})
    assert "access-control-allow-origin" not in other.headers
    both = client.get("/api/me", headers={"Origin": "https://arxivranger.example"})
    assert both.headers["access-control-allow-origin"] == "https://arxivranger.example"
