# Build from the allowlisted directory produced by stage.py.
ARG DETECTOR_SOURCE=detector
FROM python:3.11-slim-bookworm AS base
COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgl1 libglib2.0-0 libgomp1 ca-certificates && rm -rf /var/lib/apt/lists/*
ENV UV_NO_CACHE=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
WORKDIR /xcore

FROM base AS detector
COPY detector/requirements.txt /tmp/detector.lock
# Install Linux CUDA runtime dependencies from the exact PyTorch build.
# The Windows requirements file omits them because Windows wheels bundle them.
RUN uv venv /opt/detector && \
    uv pip install --python /opt/detector/bin/python --index https://download.pytorch.org/whl/cu126 \
      'torch==2.14.1+cu126' 'torchvision==0.29.2' && \
    uv pip install --python /opt/detector/bin/python --no-deps \
      --index https://download.pytorch.org/whl/cu126 --index-strategy unsafe-best-match -r /tmp/detector.lock && \
    /opt/detector/bin/python -c 'import cv2, torch, transformers, peft, bitsandbytes'
COPY detector/ detector/

FROM ${DETECTOR_SOURCE} AS worker-detector

FROM base AS llama
# Official Linux CUDA build of the same b11223 commit as the Windows server.
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /opt/llama \
    && curl --fail --location --retry 3 -o /tmp/server.tgz https://github.com/ggml-org/llama.cpp/releases/download/b11223/llama-b11223-bin-ubuntu-cuda-12.8-x64.tar.gz \
    && echo '66290e1ab6841163b9c6a3acbeffc56197e17cade008e05f2e68039db66c2bd8  /tmp/server.tgz' | sha256sum -c - \
    && tar xzf /tmp/server.tgz -C /opt/llama --strip-components=1 \
    && curl --fail --location --retry 3 -o /tmp/cudart.tgz https://github.com/ggml-org/llama.cpp/releases/download/b11223/cudart-llama-b11223-bin-ubuntu-cuda-12.8-x64.tar.gz \
    && echo 'ccd457a5835f30f46d0ffc36de07bfa6f78f5cac1ccea563644150ff7c79447e  /tmp/cudart.tgz' | sha256sum -c - \
    && tar xzf /tmp/cudart.tgz -C /opt/llama --strip-components=1 \
    && rm /tmp/server.tgz /tmp/cudart.tgz

FROM python:3.11-slim-trixie AS app
COPY --from=base /usr/local/bin/uv /usr/local/bin/uv
ENV UV_NO_CACHE=1 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
ARG APP_TORCH=cu124
COPY app/requirements.txt /tmp/app.lock
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgl1 libglib2.0-0t64 libgomp1 ca-certificates libegl1 libx11-6 libxext6 libxrender1 libsm6 fonts-dejavu-core && rm -rf /var/lib/apt/lists/* \
    && sed "s/+cu124/+${APP_TORCH}/g" /tmp/app.lock > /tmp/platform.lock \
    && uv venv /opt/app && uv pip install --python /opt/app/bin/python --index "https://download.pytorch.org/whl/${APP_TORCH}" \
      "torch==2.5.1+${APP_TORCH}" "torchvision==0.20.1+${APP_TORCH}" \
    && uv pip install --python /opt/app/bin/python --no-deps --index "https://download.pytorch.org/whl/${APP_TORCH}" \
      --index-strategy unsafe-best-match -r /tmp/platform.lock \
    && uv pip install --python /opt/app/bin/python -c /tmp/platform.lock \
      scikit-learn==1.9.1 pandas==3.1.1 pyquaternion==0.9.9 matplotlib==3.11.2 \
    && /opt/app/bin/python -c 'import cv2, open3d, torch, fastapi'
ENV PATH=/opt/app/bin:$PATH PYTHONPATH=/xcore/app \
    PI_DATA_DIR=/data PI_LOCATE_BACKEND=paligemma PI_PALIGEMMA_ADAPTER=paligemma2_grades PI_GPU_RESIDENCY=swap
COPY app/backend /xcore/app/backend
COPY app/frontend /xcore/app/frontend
WORKDIR /xcore/app

FROM app AS web
# HTTP/2 cleartext upstream permits walkthrough uploads above the Cloud Run HTTP/1 request limit.
RUN uv pip install --python /opt/app/bin/python -c /tmp/app.lock hypercorn==0.18.0
COPY web.py tickets.py shared_store.py standalone.py login.html /xcore/cloudrun/
WORKDIR /xcore/cloudrun
CMD ["/opt/app/bin/hypercorn", "web:app", "--bind", "0.0.0.0:8080"]

FROM app AS worker
ENV UV_PYTHON_INSTALL_DIR=/opt/managed-python PI_PALIGEMMA_PYTHON=/opt/detector/bin/python PI_PALIGEMMA_DIR=/xcore/detector
COPY app/splat/requirements.txt /tmp/splat.lock
RUN uv python install 3.10 && uv venv --python 3.10 /opt/splat \
    && uv pip install --python /opt/splat/bin/python --index https://download.pytorch.org/whl/cu124 'torch==2.4.1+cu124' \
    && uv pip install --python /opt/splat/bin/python --no-deps --index https://download.pytorch.org/whl/cu124 \
      --index-strategy unsafe-best-match -r /tmp/splat.lock \
    && uv pip install --python /opt/splat/bin/python --no-deps \
      'https://github.com/nerfstudio-project/gsplat/releases/download/v1.5.3/gsplat-1.5.3%2Bpt24cu124-cp310-cp310-linux_x86_64.whl#sha256=01e1fd63dc69c9945e70158c818c3bb07fedf4aabcf020e6608d264cf27cc5dd' \
    && /opt/splat/bin/python -c 'import gsplat, torch'
COPY --from=worker-detector /opt/detector /opt/detector
COPY --from=worker-detector /xcore/detector /xcore/detector
COPY --from=llama /opt/llama /opt/llama
COPY llama-server.sh /xcore/llama-server.sh
COPY app/ ./
RUN mkdir -p splat/venv/Scripts && ln -s /opt/splat/bin/python splat/venv/Scripts/python.exe \
    && mkdir -p bin/llama.cpp \
    && install -m 755 /xcore/llama-server.sh bin/llama.cpp/llama-server \
    && bin/llama.cpp/llama-server --version
COPY worker.py shared_store.py /xcore/
ENTRYPOINT ["/opt/app/bin/python", "/xcore/worker.py"]
