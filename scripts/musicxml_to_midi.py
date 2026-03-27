import sys
from pathlib import Path

try:
    from music21 import converter, instrument
except Exception as exc:
    raise SystemExit("music21 is required. Install with: python -m pip install music21") from exc


def main():
    if len(sys.argv) < 3:
        raise SystemExit("usage: musicxml_to_midi.py <input.xml|.mxl> <output.mid>")
    in_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])

    score = converter.parse(str(in_path))
    for part in score.parts:
        try:
            part.insert(0, instrument.Piano())
        except Exception:
            pass

    out_path.parent.mkdir(parents=True, exist_ok=True)
    score.write("midi", fp=str(out_path))


if __name__ == "__main__":
    main()
