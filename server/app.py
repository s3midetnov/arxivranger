"""ArxivRanger API: Google sign-in + bearer-token sessions.

Flow: the client gets a Google ID token (Google Identity Services) and POSTs it to /api/auth/google.
We verify it with Google's library (signature, expiry, issuer, audience = our client ID), upsert the user
by Google `sub`, and answer with our own random session token. The Google token is never stored or reused.
The client sends the session token as `Authorization: Bearer ...`. No cookies are involved anywhere.
"""
import hashlib
import os
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from db import Database

SESSION_DAYS = 90
EXTEND_AFTER = timedelta(days=1)  # sliding expiry is written at most once a day


def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.isoformat(timespec="seconds")


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def google_verifier(credential: str, client_id: str) -> dict:
    """Real verifier: raises ValueError for any invalid / expired / wrong-audience token."""
    from google.auth.transport import requests as g_requests
    from google.oauth2 import id_token
    return id_token.verify_oauth2_token(credential, g_requests.Request(), client_id)


class GoogleLogin(BaseModel):
    credential: str


def create_app(verifier=google_verifier, db_path: str | None = None, client_id: str | None = None,
               allowed_origins: list[str] | None = None) -> FastAPI:
    client_id = client_id or os.environ.get("GOOGLE_CLIENT_ID", "")
    db = Database(db_path or os.environ.get("DB_PATH", "arxivranger.db"))
    if allowed_origins is None:
        allowed_origins = [o.strip() for o in os.environ.get("ALLOWED_ORIGINS", "").split(",") if o.strip()]

    app = FastAPI(title="ArxivRanger API", docs_url=None, redoc_url=None, openapi_url=None)
    # Exact origins only (old + new origin can both be listed during a move). Bearer tokens: no credentials/cookies.
    app.add_middleware(CORSMiddleware, allow_origins=allowed_origins, allow_credentials=False,
                       allow_methods=["GET", "POST", "OPTIONS"], allow_headers=["Authorization", "Content-Type"],
                       max_age=600)

    @app.middleware("http")
    async def json_only(request: Request, call_next):
        # CSRF hardening on top of bearer auth: state-changing requests must be JSON (forces a CORS preflight).
        if request.method == "POST" and not request.headers.get("content-type", "").lower().startswith("application/json"):
            return Response('{"detail":"Content-Type must be application/json"}', 415, media_type="application/json")
        return await call_next(request)

    def current_user(request: Request) -> dict:
        """Auth helper for every user-data endpoint. The user id comes ONLY from the session token."""
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not token:
            raise HTTPException(401, "Not signed in")
        th, t = hash_token(token.strip()), now()
        with db.connect() as c:
            row = c.execute(
                "SELECT s.id AS sid, s.expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
                (th,)).fetchone()
            if not row or datetime.fromisoformat(row["expires_at"]) <= t:
                raise HTTPException(401, "Session expired")
            new_exp = t + timedelta(days=SESSION_DAYS)
            if new_exp - datetime.fromisoformat(row["expires_at"]) >= EXTEND_AFTER:
                c.execute("UPDATE sessions SET expires_at = ? WHERE id = ?", (iso(new_exp), row["sid"]))
        return dict(row)

    def public(u: dict) -> dict:
        return {"id": u["id"], "email": u["email"], "name": u["name"], "avatar_url": u["avatar_url"]}

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    @app.post("/api/auth/google")
    def auth_google(body: GoogleLogin):
        try:
            claims = verifier(body.credential, client_id)
        except Exception:  # noqa: BLE001  any verification failure is just "invalid token"
            raise HTTPException(401, "Invalid Google token")
        if not claims.get("sub") or claims.get("email_verified") is not True:
            raise HTTPException(401, "Google account email is not verified")
        t = now()
        token = secrets.token_urlsafe(32)  # 32 random bytes
        with db.connect() as c:
            c.execute(
                """INSERT INTO users (google_sub, email, name, avatar_url, created_at, last_login_at)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(google_sub) DO UPDATE SET email = excluded.email, name = excluded.name,
                       avatar_url = excluded.avatar_url, last_login_at = excluded.last_login_at""",
                (claims["sub"], claims.get("email"), claims.get("name"), claims.get("picture"), iso(t), iso(t)))
            user = c.execute("SELECT * FROM users WHERE google_sub = ?", (claims["sub"],)).fetchone()
            c.execute("DELETE FROM sessions WHERE expires_at <= ?", (iso(t),))  # housekeeping
            c.execute("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
                      (hash_token(token), user["id"], iso(t), iso(t + timedelta(days=SESSION_DAYS))))
        return {"token": token, "user": public(dict(user))}

    @app.post("/api/auth/logout", status_code=204)
    def logout(request: Request, user: dict = Depends(current_user)):
        _, _, token = request.headers["authorization"].partition(" ")
        with db.connect() as c:
            c.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_token(token.strip()),))
        return Response(status_code=204)

    @app.get("/api/me")
    def me(user: dict = Depends(current_user)):
        return public(user)

    app.state.current_user = current_user  # reusable dependency for future per-user (sync) endpoints
    return app
