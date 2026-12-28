"""Your own settings, kept in access-code.txt next to this file.

The file is read every time it is needed, so edits apply without a restart. It is
listed in .gitignore, so what you put in it stays on this computer.
"""

import os

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "access-code.txt")
DEFAULTS = {
    "code": "1916",                               # asked for in phone mode
    "server": "https://navidrome.example.com",    # your Navidrome address
    "folder": "",                                 # where charts are saved
}
TEMPLATE = """# Settings for YARG Auto Charter. Edit and save; no restart needed.

# Access code that phones have to enter
code={code}

# Your Navidrome address
server={server}

# Folder charts are saved to, for example your YARG songs folder
folder={folder}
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
        with open(PATH, "w", encoding="utf-8") as f:
            f.write(TEMPLATE.format(**DEFAULTS))
    return {key: values.get(key) or default for key, default in DEFAULTS.items()}
