FROM python:3.12-slim
WORKDIR /app
COPY pyproject.toml README.md ./
COPY binance_mcp ./binance_mcp
RUN pip install --no-cache-dir .
ENV MCP_TRANSPORT=http PORT=8000 MCP_PATH=/mcp
EXPOSE 8000
CMD ["binance-mcp"]
