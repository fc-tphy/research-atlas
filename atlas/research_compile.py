"""Compile one research input and run it inside the invoking job's sandbox."""

from pathlib import Path
import subprocess
import sys


if __name__ == "__main__":
    language, compiler, source, scratch, working = sys.argv[1:]
    program = str(Path(scratch) / "research-program")
    args = [compiler, "-I", working, source, "-o", program]
    built = subprocess.run(args, cwd=scratch)
    if built.returncode:
        sys.exit(built.returncode)
    sys.exit(subprocess.run([program], cwd=working).returncode)
