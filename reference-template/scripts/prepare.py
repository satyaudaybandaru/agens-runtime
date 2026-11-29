#!/usr/bin/env python3
"""Create the project data directory and print the paths an agent should use.

This is a template-provided helper, not an installer. It only creates a
directory inside the persistent workspace and reports where things live.
"""

from pathlib import Path
import os


def main() -> None:
    workspace = Path(os.environ.get("WORKSPACE_DIR", "/workspace"))
    project = workspace / "project"
    data = project / "data"
    data.mkdir(parents=True, exist_ok=True)
    print(f"workspace: {workspace}")
    print(f"project:   {project}")
    print(f"data:      {data}")


if __name__ == "__main__":
    main()
