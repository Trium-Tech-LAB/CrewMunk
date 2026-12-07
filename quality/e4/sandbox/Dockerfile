FROM docker.io/library/alpine@sha256:24bb3511a0db7b5114a4aee033c65a8a4148f39b7b80a398e548546db967a36f
RUN apk add --no-cache python3=3.12.16-r0 git=2.49.1-r0 \
    && rm -rf /tmp /var/tmp && ln -s /state/tmp /tmp && ln -s /state/tmp /var/tmp
COPY opencode /usr/local/bin/opencode
COPY entrypoint.py agent.py bridge.py probes.py /opt/e4/
RUN chmod 755 /usr/local/bin/opencode && chmod -R go-w /opt/e4
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python3", "/opt/e4/entrypoint.py"]
