FROM python:3.13-slim
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py db.py main.py ./
ENV DB_PATH=/data/arxivranger.db
EXPOSE 8080
# one process: SQLite is a single-writer file on one volume, so run exactly one machine
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080"]
