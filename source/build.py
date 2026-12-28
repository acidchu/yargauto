#!/usr/bin/env python3
"""Build the two single-file pages from app/ and vendor/.

  dist/yarg-auto-charter.html  web version: fonts and JSZip load from the internet
  desktop/app/index.html       desktop version: fonts and JSZip inlined so the app works offline
                               (the Go program embeds this file, so run this before `go build`)

Usage: python3 build.py
"""
import base64
import os
import re

ROOT = os.path.dirname(os.path.abspath(__file__))
HEAD = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<style>[hidden]{display:none!important}</style></head><body>')
TAIL = '</body></html>'
WEB_FONTS = ('<link rel="preconnect" href="https://fonts.googleapis.com">\n'
             '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n'
             '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700'
             '&family=JetBrains+Mono:wght@400;500&family=Saira+Condensed:wght@600;700;800&display=swap">')
WEB_JSZIP = '<script src="https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js"></script>'


def read(path, mode='r'):
    with open(os.path.join(ROOT, path), mode, **({} if 'b' in mode else {'encoding': 'utf-8'})) as f:
        return f.read()


def write(path, text):
    full = os.path.join(ROOT, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print(f'{path}: {len(text.encode("utf-8")):,} bytes')


def inline_fonts():
    def data_url(m):
        b64 = base64.b64encode(read('vendor/' + m.group(1), 'rb')).decode()
        return f'url(data:font/woff2;base64,{b64})'
    css = re.sub(r'url\((fonts/[^)]+)\)', data_url, read('vendor/fonts.css')).replace('\n', '')
    return f'<style>{css}</style>'


def page(fonts, jszip):
    ui = read('app/ui.html')
    engine = read('app/engine.js')
    for marker in ('<!-- @FONTS -->', '<!-- @JSZIP -->', '<script src="engine.js"></script>'):
        assert ui.count(marker) == 1, f'app/ui.html must contain {marker} once'
    ui = ui.replace('<!-- @FONTS -->', fonts).replace('<!-- @JSZIP -->', jszip)
    ui = ui.replace('<script src="engine.js"></script>', '<script>\n' + engine.rstrip('\n') + '\n\n</script>')
    return HEAD + ui + TAIL


if __name__ == '__main__':
    write('dist/yarg-auto-charter.html', page(WEB_FONTS, WEB_JSZIP))
    write('desktop/app/index.html', page(inline_fonts(), '<script>' + read('vendor/jszip.min.js').rstrip('\n') + '</script>'))
