#!/bin/sh
# certificates.sh <directory> <host> <host>: one leaf for the two hosts of another tier, by the authority that
# tests/browser-gate/certificates.sh has just made there. That one knows the hosts of preprod only.
set -eu
cd "$1"
umask 022
openssl req -newkey rsa:2048 -nodes -keyout tls.key -out tls.csr -subj "/CN=$2" 2>/dev/null
printf 'subjectAltName=DNS:%s,DNS:%s\nextendedKeyUsage=serverAuth\n' "$2" "$3" > tls.ext
openssl x509 -req -in tls.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile tls.ext -out tls.crt 2>/dev/null
openssl verify -CAfile ca.crt tls.crt
