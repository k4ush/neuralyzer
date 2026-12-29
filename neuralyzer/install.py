"""Download only the pinned public weights, configuration and tokenizer."""

import tiktoken
from huggingface_hub import snapshot_download

if __name__ == "__main__":
    snapshot_download(
        "OpenMed/privacy-filter-nemotron-mlx-8bit",
        revision="32b4bb14230032f8e3278e66519bb0622c89bd0c",
        token=False,
        local_dir=".local/model",
        allow_patterns=["*.json", "weights.safetensors"],
    )
    tiktoken.get_encoding("o200k_base")
