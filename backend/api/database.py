

import logging
import os
from typing import AsyncGenerator

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import declarative_base

log = logging.getLogger(__name__)

# Vercel functions can only write to /tmp, so the default SQLite file lives there.
DEFAULT_SQLITE_URL = (
    "sqlite+aiosqlite:////tmp/raceintel.db" if os.getenv("VERCEL") else "sqlite+aiosqlite:///./raceintel.db"
)
DATABASE_URL = os.getenv("DATABASE_URL", DEFAULT_SQLITE_URL)

Base = declarative_base()

_engine = create_async_engine(
    DATABASE_URL,
    future=True,
    echo=False,
    pool_pre_ping=True,
)

SessionLocal = async_sessionmaker(
    bind=_engine,
    expire_on_commit=False,
    autoflush=False,
    class_=AsyncSession,
)


async def init_db() -> None:
    """Initialize database tables."""
    from .models import Driver, Lap, Race, Weather  # noqa: F401

    async with _engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    log.info("DB initialized")


async def get_session() -> AsyncGenerator[AsyncSession, None]:
    """Get database session."""
    async with SessionLocal() as session:
        yield session


async def ping_db() -> bool:
    """Ping database to check connection."""
    try:
        async with _engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        return True
    except Exception as e:
        log.error("DB ping failed: %s", e)
        return False
