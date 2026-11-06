import os
import sys
from pathlib import Path
from unittest import mock

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# main.py reads these at import time
os.environ.update(
    SESSION_SECRET="test-session-secret",
    GOOGLE_CLIENT_ID="test-client-id",
    GOOGLE_CLIENT_SECRET="test-client-secret",
    APP_URL="https://app.example",
    LASTFM_API_KEY="test-lastfm-key",
    LASTFM_SECRET="test-lastfm-secret",
    TASK_SECRET="test-task-secret",
    ALLOWED_LASTFM_USERS="alice,Bob",
    HTTPS_ONLY="false",
)


@pytest.fixture(scope="session")
def main_module():
    """Import main with Firestore stubbed out (no credentials needed)."""
    from google.cloud import firestore

    with mock.patch.object(firestore, "Client", mock.MagicMock()):
        import main
    return main


@pytest.fixture
def client(main_module):
    from fastapi.testclient import TestClient

    return TestClient(main_module.app)
