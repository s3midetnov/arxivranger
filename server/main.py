"""uvicorn entry point: `uvicorn main:app` (configuration comes from the environment, see ../.env.example)."""
from app import create_app

app = create_app()
