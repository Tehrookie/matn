"""Runs through the actual Surya seccomp branch, including a descendant probe."""
import json
from pathlib import Path
import socket
import subprocess
import sys
for family in [socket.AF_INET, socket.AF_INET6]:
 try:
  connection = socket.socket(family,socket.SOCK_STREAM)
 except PermissionError:
  pass
 else:
  connection.close()
  raise AssertionError('Internet transport permitted')
with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM):
 pass
if '--child' not in sys.argv:
 subprocess.run([sys.executable,__file__,'--child'],check=True)
 Path(sys.argv[4]).write_text(json.dumps({'IPv4':'Denied','IPv6':'Denied','Unix':'Allowed','descendant':'Denied'}))
