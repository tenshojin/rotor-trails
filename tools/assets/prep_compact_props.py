"""Create lower-memory scenery GLBs; keep every geometry, UV, material and node.

Run with Python + Pillow after exporting full models. This only processes the
per-map scenery; cockpit graphics, instruments and labels use their original assets.
"""
import io
import json
import struct
from hashlib import sha256
from pathlib import Path

from PIL import Image

BASE = Path(__file__).resolve().parents[2] / "public/models"


def compact(src, dst):
    source = src.read_bytes()
    assert source[:4] == b"glTF" and struct.unpack_from("<I", source, 4)[0] == 2
    json_length = struct.unpack_from("<I", source, 12)[0]
    gltf = json.loads(source[20:20 + json_length])
    binary = memoryview(source)[28 + json_length:]
    assert len(gltf["buffers"]) == 1 and "uri" not in gltf["buffers"][0]
    views = {i["bufferView"]: i for i in gltf["images"]}
    content = bytearray()
    offsets = {}
    for index, view in enumerate(gltf["bufferViews"]):
        assert view["buffer"] == 0
        start = view.get("byteOffset", 0)
        data = binary[start:start + view["byteLength"]]
        if index in views:
            spec = views[index]
            assert spec["mimeType"] == "image/webp"
            with Image.open(io.BytesIO(data)) as original:
                image = original.resize(tuple(max(1, n // 2) for n in original.size), Image.Resampling.LANCZOS)
                encoded = io.BytesIO()
                image.save(encoded, format="WEBP", quality=86, method=5)
                data = encoded.getvalue()
        # Some authored LODs share byte-identical Draco meshes. Keep their separate
        # GLTF views (other fields may differ), but store the payload only once.
        key = sha256(data).digest()
        if key not in offsets:
            content.extend(b"\0" * (-len(content) % 4))
            offsets[key] = len(content)
            content.extend(data)
        view["byteOffset"] = offsets[key]
        view["byteLength"] = len(data)
    gltf["buffers"][0]["byteLength"] = len(content)
    content.extend(b"\0" * (-len(content) % 4))
    jd = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    jd += b" " * (-len(jd) % 4)
    total = 28 + len(jd) + len(content)
    dst.write_bytes(struct.pack("<4sIII4s", b"glTF", 2, total, len(jd), b"JSON")
                    + jd + struct.pack("<I4s", len(content), b"BIN\0") + content)
    print(src.name, len(source), "->", total)


if __name__ == "__main__":
    out = BASE / "compact"
    out.mkdir(exist_ok=True)
    for file in sorted(BASE.glob("props_*.glb")):
        compact(file, out / file.name)
