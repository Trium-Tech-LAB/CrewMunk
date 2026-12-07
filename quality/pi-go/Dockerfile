# Pi-on-Go guest image only. The E4 OpenCode image (quality/e4/sandbox/Dockerfile) and its
# digest stay separate: no E4 receipt depends on this image. Build context: quality/.
# The Pi runtime is not baked in; it arrives through the checked read-only staging mount.
FROM docker.io/library/alpine@sha256:24bb3511a0db7b5114a4aee033c65a8a4148f39b7b80a398e548546db967a36f
RUN apk add --no-cache python3=3.12.16-r0 git=2.49.1-r0 nodejs=22.23.5-r0 \
    && rm -rf /tmp /var/tmp && ln -s /state/tmp /tmp && ln -s /state/tmp /var/tmp \
    && mkdir /opt/pi
COPY e4/sandbox/entrypoint.py e4/sandbox/agent.py e4/sandbox/bridge.py e4/sandbox/probes.py /opt/e4/
COPY pi-go/image_receipt.py /opt/pi-go/
RUN chmod -R go-w /opt/e4 /opt/pi-go \
    && python3 -I /opt/pi-go/image_receipt.py \
    && chmod 444 /opt/pi-go/image-receipt.json
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python3", "/opt/e4/entrypoint.py"]
