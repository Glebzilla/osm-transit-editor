import base64
import json
import os
import re
import smtplib
import uuid
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formatdate

import boto3

ALLOWED_EXT = ('.osm', '.xml', '.txt', '.png', '.jpg', '.jpeg', '.zip')
MAX_FILE_BYTES = 3 * 1024 * 1024
CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
}


def response(status, payload):
    return {
        'statusCode': status,
        'headers': CORS,
        'body': json.dumps(payload, ensure_ascii=False),
    }


def safe_name(name):
    name = os.path.basename(str(name or 'file.bin'))
    return re.sub(r'[^A-Za-z0-9._-]+', '_', name)[:100] or 'file.bin'


def text(value, limit):
    return str(value or '').strip()[:limit]


def parse_event(event):
    body = event.get('body') or ''
    if event.get('isBase64Encoded'):
        body = base64.b64decode(body).decode('utf-8', errors='replace')
    return json.loads(body) if body else {}


def upload_to_storage(prefix, key, data, content_type):
    endpoint = os.environ.get('S3_ENDPOINT', 'https://storage.yandexcloud.net')
    bucket = os.environ['S3_BUCKET']
    s3 = boto3.client(
        's3',
        endpoint_url=endpoint,
        aws_access_key_id=os.environ['AWS_ACCESS_KEY_ID'],
        aws_secret_access_key=os.environ['AWS_SECRET_ACCESS_KEY'],
    )
    s3.put_object(Bucket=bucket, Key=prefix + key, Body=data, ContentType=content_type)


def send_email(subject, body_text, attachment=None):
    host = os.environ.get('SMTP_HOST', 'smtp.yandex.ru')
    port = int(os.environ.get('SMTP_PORT', '465'))
    user = os.environ.get('SMTP_USER', '')
    password = os.environ.get('SMTP_PASSWORD', '')
    to_addr = os.environ.get('FEEDBACK_TO', user)
    if not user or not password or not to_addr:
        return False
    msg = EmailMessage()
    msg['From'] = user
    msg['To'] = to_addr
    msg['Subject'] = subject
    msg['Date'] = formatdate(localtime=True)
    msg.set_content(body_text)
    if attachment:
        fname, ftype, raw = attachment
        maintype, _, subtype = (ftype or 'application/octet-stream').partition('/')
        msg.add_attachment(raw, maintype=maintype or 'application', subtype=subtype or 'octet-stream', filename=fname)
    with smtplib.SMTP_SSL(host, port, timeout=20) as smtp:
        smtp.login(user, password)
        smtp.send_message(msg)
    return True


def handler(event, context):
    method = (event.get('httpMethod') or '').upper()
    if method == 'OPTIONS':
        return {'statusCode': 204, 'headers': CORS, 'body': ''}
    if method != 'POST':
        return response(405, {'ok': False, 'error': 'method not allowed'})
    try:
        raw = parse_event(event)
    except Exception:
        return response(400, {'ok': False, 'error': 'bad json'})

    if str(raw.get('website') or '').strip():
        return response(200, {'ok': True})  # honeypot

    topic = text(raw.get('topic'), 60)
    what = text(raw.get('what'), 5000)
    happened = text(raw.get('happened'), 10000)
    contact = text(raw.get('contact'), 500)
    if not what and not happened:
        return response(400, {'ok': False, 'error': 'empty feedback'})
    context = raw.get('context') if isinstance(raw.get('context'), dict) else {}

    file_info = raw.get('file') if isinstance(raw.get('file'), dict) else None
    file_payload = None
    if file_info:
        name = safe_name(file_info.get('name'))
        if not name.lower().endswith(ALLOWED_EXT):
            return response(400, {'ok': False, 'error': 'file type not allowed'})
        ftype = text(file_info.get('type'), 120) or 'application/octet-stream'
        try:
            data = base64.b64decode(str(file_info.get('dataBase64') or ''), validate=True)
        except Exception:
            return response(400, {'ok': False, 'error': 'bad file data'})
        if len(data) > MAX_FILE_BYTES:
            return response(413, {'ok': False, 'error': 'file too large'})
        file_payload = (name, ftype, data)

    now = datetime.now(timezone.utc)
    fid = now.strftime('%Y%m%dT%H%M%SZ') + '_' + uuid.uuid4().hex[:8]
    day = now.strftime('%Y-%m-%d')
    record = {
        'id': fid,
        'receivedAt': now.isoformat(),
        'topic': topic,
        'what': what,
        'happened': happened,
        'contact': contact,
        'context': context,
        'file': ({'name': file_payload[0], 'type': file_payload[1], 'size': len(file_payload[2])} if file_payload else None),
    }

    stored = False
    emailed = False
    errors = []
    if os.environ.get('S3_BUCKET'):
        try:
            prefix = 'feedback/' + day + '/'
            upload_to_storage(prefix, fid + '.json', json.dumps(record, ensure_ascii=False, indent=2).encode('utf-8'), 'application/json')
            if file_payload:
                upload_to_storage(prefix, fid + '_' + file_payload[0], file_payload[2], file_payload[1])
            stored = True
        except Exception as exc:
            errors.append('storage: ' + str(exc))
    if os.environ.get('SMTP_USER') and os.environ.get('SMTP_PASSWORD'):
        try:
            lines = [
                'Новый отзыв: ' + fid,
                'Тема: ' + topic,
                '',
                'Что делал:',
                what or '-',
                '',
                'Что произошло:',
                happened or '-',
                '',
                'Контакт: ' + (contact or '-'),
                '',
                'Контекст:',
                json.dumps(context, ensure_ascii=False, indent=2),
            ]
            if file_payload:
                lines += ['', 'Файл: ' + file_payload[0] + ' (' + str(len(file_payload[2])) + ' байт)']
            emailed = send_email('OSM Transit Editor: отзыв ' + fid, '\n'.join(lines), file_payload)
        except Exception as exc:
            errors.append('email: ' + str(exc))

    if not stored and not emailed:
        return response(500, {'ok': False, 'error': '; '.join(errors) or 'neither storage nor email configured'})
    return response(200, {'ok': True, 'id': fid})
