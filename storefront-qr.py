#!/usr/bin/env python3
"""Generate a printable QR for the final, configured public Aegis storefront."""
import argparse
from pathlib import Path
from urllib.parse import urlsplit

import qrcode

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('url', help='The published public storefront HTTPS URL')
parser.add_argument('output', type=Path, help='Output PNG location')
args = parser.parse_args()
url = urlsplit(args.url)
host = url.hostname or ''
if (
    url.scheme != 'https' or url.username or url.password or url.port is not None
    or url.path not in ('', '/') or url.query or url.fragment
    or '.' not in host or host.endswith(('.localhost', '.local', '.manus.computer', '.example'))
    or host.split('.')[0] in ('studio', 'owner', 'admin', 'preview', 'staging')
    or args.output.suffix.lower() != '.png'
):
    parser.error('Use the final public HTTPS hostname with no query or port, and a PNG output.')

code = qrcode.QRCode(error_correction=qrcode.constants.ERROR_CORRECT_Q, box_size=16, border=4)
code.add_data(f'https://{host}/')
code.make(fit=True)
code.make_image(fill_color='black', back_color='white').save(args.output)
