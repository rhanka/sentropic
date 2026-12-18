#!/bin/sh
# certificates.sh <directory>: the gate's authority and one leaf for both hosts.
set -eu
cd "$1"
umask 022
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj '/CN=Remote gate authority' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign' 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout tls.key -out tls.csr -subj '/CN=preprod.remote.sent-tech.ca' 2>/dev/null
printf 'subjectAltName=DNS:preprod.remote.sent-tech.ca,DNS:preprod.auth.sent-tech.ca\nextendedKeyUsage=serverAuth\n' > tls.ext
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
openssl verify -CAfile ca.crt tls.crt
