"""Loopback-only, stateless redaction. No forwarding or provider credentials."""

import asyncio
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from hashlib import sha256
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware

from neuralyzer.masking import mask


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(max_length=32_000)


def load_model():
    # tiktoken otherwise retries a download at runtime on cache miss or corruption.
    cache = Path(os.environ["TIKTOKEN_CACHE_DIR"])
    tokenizer = cache / "fb374d419588a4632f3f557e76b4b70aebbca790"
    digest = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d"
    if not tokenizer.exists() or sha256(tokenizer.read_bytes()).hexdigest() != digest:
        raise RuntimeError("Tokenizer missing or corrupt. Run make install.")

    from openmed.mlx.inference import PrivacyFilterMLXPipeline

    pipeline = PrivacyFilterMLXPipeline(".local/model")
    pipeline("Ready")
    return pipeline


def create_app(load=load_model):
    @asynccontextmanager
    async def lifespan(app):
        # Keep MLX initialization and inference on the same worker.
        with ThreadPoolExecutor(max_workers=1) as pool:
            app.state.pool = pool
            app.state.predict = pool.submit(load).result()
            yield

    app = FastAPI(lifespan=lifespan, openapi_url=None)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])

    @app.get("/health")
    async def health():
        return {"ready": True}

    @app.post("/scrub")
    async def scrub(request: Request):
        media_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
        if "origin" in request.headers or media_type != "application/json":
            raise HTTPException(415, "Local JSON clients only")
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 400_000:
                raise HTTPException(413, "Request too large")
            body.extend(chunk)
        try:
            text = Input.model_validate_json(body).text
        except ValidationError:
            raise HTTPException(422, "Expected one text field, at most 32000 characters") from None
        try:
            spans = await asyncio.get_running_loop().run_in_executor(
                app.state.pool, app.state.predict, text
            )
            return {"text": mask(text, spans)}
        except Exception:
            # Library exceptions can contain private input. Never echo or log it.
            raise HTTPException(503, "Redaction failed") from None

    return app


if __name__ == "__main__":
    uvicorn.run(create_app(), host="127.0.0.1", port=8787, access_log=False,
                proxy_headers=False, limit_concurrency=128)
