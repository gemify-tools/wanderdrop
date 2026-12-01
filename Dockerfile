FROM caddy:2-alpine

COPY Caddyfile /etc/caddy/Caddyfile
# Only the files the page loads; tools/ stays local (its pages are for building data).
COPY index.html config.js /srv/
COPY css /srv/css
COPY js /srv/js
COPY data /srv/data

EXPOSE 4993
