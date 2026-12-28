"""Your own settings, kept in access-code.txt next to this file.

The file is read every time it is needed, so edits apply without a restart. It is
listed in .gitignore, so what you put in it stays on this computer.
"""

import os
import sys

# beside this file, or beside the .exe in the packaged version
_HOME = sys.executable if getattr(sys, "frozen", False) else os.path.abspath(__file__)
# AUTOCHART_DATA puts your files somewhere else, such as a container volume
PATH = os.path.join(os.environ.get("AUTOCHART_DATA") or os.path.dirname(_HOME), "access-code.txt")
DEFAULTS = {
    "code": "1916",                               # asked for in phone mode
    "server": "https://navidrome.example.com",    # your Navidrome address
    "folder": os.environ.get("AUTOCHART_SONGS", ""),  # where charts are saved
    "phone": "no",                                # .exe only: let phones connect
}
TEMPLATE = """# Settings for YARG Auto Charter. Edit and save; no restart needed.

# Access code that phones have to enter
code={code}

# Your Navidrome address
server={server}

# Folder charts are saved to, for example your YARG songs folder
folder={folder}

# yes = the .exe also serves phones on your network (restart it after changing)
phone={phone}
"""


def load():
    values = {}
    try:
        with open(PATH, encoding="utf-8-sig") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                key, separator, value = line.partition("=")
                if separator and key.strip().lower() in DEFAULTS:
                    values[key.strip().lower()] = value.strip().strip('"')
                elif not separator:
                    values.setdefault("code", line)  # a file holding only the code
    except FileNotFoundError:
        os.makedirs(os.path.dirname(PATH), exist_ok=True)
        with open(PATH, "w", encoding="utf-8") as f:
            f.write(TEMPLATE.format(**DEFAULTS))
    return {key: values.get(key) or default for key, default in DEFAULTS.items()}
