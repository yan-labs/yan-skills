#!/usr/bin/env python3
"""Only synthetic, runtime-assembled fixtures; never print unfiltered failures."""
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
BIN = ROOT / 'bin'
env = {**os.environ, 'PATH': str(BIN) + os.pathsep + os.environ['PATH']}
checks = 0


def check(condition, label):
    global checks
    if not condition:
        raise AssertionError(label)
    checks += 1


def run(text, *args):
    return subprocess.run(['redact', *args], input=text, text=True,
                          capture_output=True, env=env)


def check_numbered_and_serialized_config():
    password = 'fake%' + 'dev919'
    escaped = 'quoted' + '\\" fragment, suffix'
    encoded = base64.b64encode(b'test marker').decode()
    numbered = f"25:      password: '{password}',\n"
    numbered_redis = f"config.test.ts:49:          password: '{password}',\n"
    connection = f'27: DATABASE_URL=postgresql://test:{password}@db.invalid/fixture\n'
    env_assignment = f'32: export DB_PASS={json.dumps(escaped)}\n'
    ordinary = '27:00 timer\n28:   public ready\n'
    source = numbered + numbered_redis + connection + env_assignment + ordinary
    expected = (
        "25:      password: '<redacted:password>',\n"
        "config.test.ts:49:          password: '<redacted:password>',\n"
        "27: DATABASE_URL=postgresql://test:<redacted:password>@db.invalid/fixture\n"
        '32: export DB_PASS="<redacted:pass>"\n'
        + ordinary
    )
    result = run(source)
    check(result.returncode == 0 and result.stdout == expected, 'numbered configuration preserves location and neighbors')
    wrapped = json.dumps({'type': 'output', 'output': json.dumps({'stdout': source})}) + '\n'
    result = run(wrapped)
    check(result.returncode == 0 and json.loads(json.loads(result.stdout)['output'])['stdout'] == expected,
          'JSON log with escaped quotes and line breaks uses the same configuration masking')
    manifest = {
        'apiVersion': 'v1',
        'data': {'opaque': encoded},
        'kind': 'Secret',
        'metadata': {'name': 'synthetic', 'annotations': {'description': encoded}},
    }
    for indent in (None, 2):
        manifest_source = json.dumps(manifest, indent=indent) + '\n'
        result = run(manifest_source)
        expected = {**manifest, 'data': {'opaque': '<redacted:secret>'}}
        check(result.returncode == 0 and json.loads(result.stdout) == expected,
              'JSON Secret redacts only its data field')
        check(len(result.stdout.splitlines()) == len(manifest_source.splitlines()),
              'JSON Secret preserves line count')
        check(run(result.stdout).stdout == result.stdout, 'JSON Secret masking is idempotent')
    listed = json.dumps({'kind': 'List', 'items': [manifest, {'kind': 'ConfigMap', 'data': {'opaque': encoded}}]})
    result = json.loads(run(listed).stdout)
    check(result['items'][0]['data']['opaque'] == '<redacted:secret>'
          and result['items'][1]['data']['opaque'] == encoded,
          'JSON list preserves ConfigMap data while masking Secret data')
    yaml = (
        'apiVersion: v1\n'
        'data:\n'
        f'  opaque: {encoded}\n'
        'kind: Secret\n'
        'stringData:\n'
        '  fixture: | # preserve the block header\n'
        f'    {escaped}\n'
        'metadata:\n'
        '  name: synthetic\n'
        '---\n'
        'apiVersion: v1\n'
        'kind: ConfigMap\n'
        f'data:\n  opaque: {encoded}\n'
    )
    result = run(yaml)
    check(result.returncode == 0 and result.stdout == yaml.replace(encoded, '<redacted:secret>', 1)
          .replace(escaped, '<redacted:secret>'), 'YAML Secret base64 and stringData are masked')
    flow = f'kind: Secret\napiVersion: v1\ndata: {{opaque: {encoded}}} # maintain note\n'
    check(run(flow).stdout == flow.replace(encoded, '<redacted:secret>'),
          'YAML Secret with kind first and a flow mapping masks data')
    with tempfile.TemporaryDirectory(prefix='redact-numbered-') as folder:
        path = Path(folder) / 'secret.yaml'
        path.write_text(yaml)
        result = subprocess.run(['safe-grep', '^    quoted', path], capture_output=True, text=True, env=env)
        check(result.returncode == 0 and result.stdout == f'{path}:7:    <redacted:secret>\n',
              'safe-grep masks a Secret value selected by itself')



def check_multiline_json_secret():
    data_value = base64.b64encode(b'fixture bytes').decode()
    string_value = 'fixture } with "quotes" and [brackets]'
    manifest = {
        'kind': 'Secret',
        'data': {'opaque': data_value},
        'stringData': {'message': string_value},
        'metadata': {'name': 'ordinary fixture'},
    }
    source = json.dumps(manifest, indent=2) + '\n'
    expected = source.replace(json.dumps(data_value), '"<redacted:secret>"')
    expected = expected.replace(json.dumps(string_value), '"<redacted:secret>"')

    for indentation in ('', '  ', None):
        def indent(text):
            return [line.lstrip() if indentation is None else indentation + line
                    for line in text.splitlines(keepends=True)]

        for prefix in (None, '', 'fixtures/config.json:', 'fixture:'):
            def render(text):
                lines = indent(text)
                if prefix is not None:
                    lines = [f'{prefix}{number}:{line}' for number, line in enumerate(lines, 21)]
                return 'ordinary start\n' + ''.join(lines) + 'ordinary end\n'

            result = run(render(source))
            check(result.returncode == 0 and result.stdout == render(expected),
                  f'multiline Secret fields, line count and neighboring text ({indentation!r}, {prefix!r})')

    with tempfile.TemporaryDirectory(prefix='redact-json-') as folder:
        path = Path(folder) / 'fixture.json'
        path.write_text(''.join('  ' + line for line in source.splitlines(keepends=True)))
        result = subprocess.run(['safe-grep', 'opaque|message', path],
                                capture_output=True, text=True, env=env)
        selected = ''.join(f'{path}:{number}:  {line}'
                           for number, line in enumerate(expected.splitlines(keepends=True), 1)
                           if '"opaque"' in line or '"message"' in line)
        check(result.returncode == 0 and result.stdout == selected,
              'safe-grep preserves locations for both fields of an indented JSON Secret')


def check_credentials(secret):
    marker = 'tail-only-' + 'fake918'
    value = secret + ' ' + marker + ',}'
    jdbc_value = value.replace('}', '}}')
    fixtures = {
        'scheme driver URL': f'postgresql+psycopg://fake:{secret}@db.invalid/db',
        'connection properties': f'jdbc:sqlserver://db;user=fake;password={{{jdbc_value}}};encrypt=true',
        'libpq keywords': f"host=db user=fake password='{value}' port=5432",
        'pgpass record': f'localhost:5432:db:fake:{value}',
        'CLI with equals': f'client --password="{value}" --host db',
        'CLI with space': f"client --password '{value}' --host db",
        'CLI with escaped space': f'client --password {secret}\\ {marker} --host db',
        'CLI SSH': f"sshpass -p '{value}' ssh db",
        'CLI MySQL': f'mysql -p"{value}" -u fake',
        'CLI argument array': f'["--password", "{value}", "--read-only"]',
        'environment': f'export DB_PASS="{value}"',
        'YAML quoted': f'db_pass: "{value}"',
        'YAML plain': f'db_pass: {value} # synthetic note',
        'JSON': json.dumps({'db_pass': value, 'port': 5432}),
        'script assignment': f'const dbPass = "{value}";',
        'script setter': f'config.setPassword("{value}");',
        'before base64': f"printf '%s' 'password={value}' | base64",
        'credential containing a hexadecimal SHA': f'password={"0a12bc34" * 5}',
        'multiline DSN': f'database_url: >-\n  postgres://fake:\n  {value}@db.invalid/db\nport: 5432',
        'indented multiline scalar': f'database:\n  password:\n    {secret}\n    {marker}\n  port: 5432',
        'multiline password': f'database:\n  password: |\n    {secret}\n    {marker}\n  port: 5432',
        'JSON value on next line': json.dumps({'db_pass': value, 'port': 5432}, indent=2)
        .replace('"db_pass": ', '"db_pass":\n    '),
    }
    for label, source in fixtures.items():
        result = run(source)
        check(result.returncode == 0 and secret not in result.stdout and marker not in result.stdout
              and '<redacted:' in result.stdout, label + ' masks whole credential')
        check(len(result.stdout.splitlines()) == len(source.splitlines()), label + ' preserves line count')
        check(run(result.stdout).stdout == result.stdout, label + ' is idempotent')
    check('0a12bc34' * 5 not in run(fixtures['credential containing a hexadecimal SHA']).stdout,
          'known credential masks a hex value')
    ordinary = ('commit ' + '0a12bc34' * 5 + '\n'
                'task alert562-fu-4001-g3242-t1\n'
                '普通说明：数据库配置已经更新。\n'
                'SELECT id FROM database\n'
                'psql --password --host db\n'
                'docker build --secret id=npmrc,src=/tmp/n .\n'
                'printf "%s" "release notes" | base64\n'
                'description: >\n  ordinary text\n')
    check(run(ordinary).stdout == ordinary, 'commit, task ID, prose and ordinary commands preserved')
    check(run(fixtures['multiline password']).stdout.endswith('  port: 5432'),
          'YAML block ends at sibling field')
    check(run(fixtures['multiline DSN']).stdout.startswith('database_url: >-\n'),
          'multiline connection retains YAML block syntax')
    with tempfile.TemporaryDirectory(prefix='redact-multiline-') as directory:
        path = Path(directory) / 'database.yml'
        path.write_text(fixtures['multiline password'] + '\n', encoding='utf-8')
        result = subprocess.run(['safe-grep', 'tail-only', str(path)], capture_output=True, text=True, env=env)
        check(result.returncode == 0 and result.stdout == f'{path}:4:    <redacted:password>\n',
              'safe-grep masks a body-only match in multiline database config')


def check_edge_literals():
    hx = 'a7c309ef' * 5
    b64 = 'abc/def+ghiJ' * 2 + '=='
    rows = [
        f'var EXPORT_SIGNING_KEY = "{hx}";',
        f"var EXPORT_SECONDARY_KEY = '{b64}';",
        f'const config = {{"oldSign": "{hx}", saltV2: "{b64}"}};',
        f'const keyList = ["{hx}", "{b64}"];',
        f'const legacySignatures = [\n  "{hx}",\n  "{b64}"\n];',
        f'const signingSalt = `{hx}`;',
        f'OLD_SIGN={b64}',
        f'const oldSignKey: string = "{hx}";',
        f'if (oldSign === "{hx}") return;',
        f'createSign(path, "{b64}");',
        f'var exportSigningKey =\n  "{hx}";',
        f'const legacySalt =\n  ["{b64}"];',
        f'const legacyKey = "/{b64}";',
        f'const oldKey = env.oldKey || "{hx}";',
        f'const cfg = {{tokenList: ["{hx}"], secretList: ["{b64}"]}};',
        f'const signKeys = [{{value: "{hx}"}}, "{b64}"];',
    ]
    source = '\n'.join(rows) + '\n'
    ordinary = (f'commit={hx} digest=sha256:{hx} run_id=12345678901234567890\n'
                f'address=192.0.2.10 keyUrl="https://example.org/{hx}"\n'
                'signMethod="HMAC-SHA256" key="short"\n')
    result = run(source + ordinary)
    check(result.returncode == 0 and hx not in result.stdout[:-len(ordinary)]
          and b64 not in result.stdout and result.stdout.endswith(ordinary)
          and result.stdout.count('\n') == (source + ordinary).count('\n'), 'edge literals and metadata')
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'edge.js'
        path.write_text(source)
        found = subprocess.run(['safe-grep', 'a7c3|abc/', str(path)],
                               capture_output=True, text=True, env=env)
        check(found.returncode == 0 and len(found.stdout.splitlines()) == len(rows) + 1
              and hx not in found.stdout and b64 not in found.stdout, 'edge literal matches')


def check_positional_crypto():
    s_mix = 'Ab1$' + 'cd2@' + 'ef34' + '5678'
    s_hex = 'a7c309ef' * 4
    s_b64 = 'Xy9/Za8+Bc7dEf6g' + '=='
    s_short = 'OldK' + 'ey99'
    p1, p2 = 'PartOne$' + '11', 'PartTwo@' + '22'
    must_mask = [
        ('createHmac double quotes mixed+$@',
         f'  const hmac = crypto.createHmac("sha256", "{s_mix}");\n',
         '  const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (s_mix,)),
        ('createHmac single quotes no receiver',
         f"const hmac = createHmac('sha256', '{s_mix}');\n",
         "const hmac = createHmac('sha256', '<redacted:secret>');\n",
         (s_mix,)),
        ('createHmac backtick template literal',
         f'const hmac = crypto.createHmac("sha256", `{s_mix}`);\n',
         'const hmac = crypto.createHmac("sha256", `<redacted:secret>`);\n',
         (s_mix,)),
        ('createHmac hex literal',
         f'const hmac = crypto.createHmac("sha256", "{s_hex}");\n',
         'const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (s_hex,)),
        ('createHmac base64 literal',
         f'const hmac = crypto.createHmac("sha256", "{s_b64}");\n',
         'const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (s_b64,)),
        ('createHmac short literal',
         f'const hmac = crypto.createHmac("sha256", "{s_short}");\n',
         'const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (s_short,)),
        ('createHmac string concat',
         f'const hmac = crypto.createHmac("sha256", "{p1}" + "{p2}");\n',
         'const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (p1, p2)),
        ('createHmac var plus literal',
         f'const hmac = crypto.createHmac("sha256", env.PREFIX + "{s_mix}");\n',
         'const hmac = crypto.createHmac("sha256", env.PREFIX + "<redacted:secret>");\n',
         (s_mix,)),
        ('createHmac literal plus var plus literal',
         f'const hmac = crypto.createHmac("sha256", "{p1}" + mid + "{p2}");\n',
         'const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (p1, p2)),
        ('createHmac || fallback',
         f'const hmac = crypto.createHmac("sha256", process.env.CDN_SIGNING_KEY || "{s_mix}");\n',
         'const hmac = crypto.createHmac("sha256", process.env.CDN_SIGNING_KEY || "<redacted:secret>");\n',
         (s_mix,)),
        ('createHmac ?? fallback',
         f'const hmac = crypto.createHmac("sha256", process.env.CDN_SIGNING_KEY ?? "{s_mix}");\n',
         'const hmac = crypto.createHmac("sha256", process.env.CDN_SIGNING_KEY ?? "<redacted:secret>");\n',
         (s_mix,)),
        ('createHmac bracket env || fallback',
         f'const hmac = crypto.createHmac("sha256", env["CDN_KEY"] || "{s_mix}");\n',
         'const hmac = crypto.createHmac("sha256", env["CDN_KEY"] || "<redacted:secret>");\n',
         (s_mix,)),
        ('createHmac Buffer.from utf8',
         f'const hmac = crypto.createHmac("sha256", Buffer.from("{s_mix}", "utf8"));\n',
         'const hmac = crypto.createHmac("sha256", Buffer.from("<redacted:secret>", "utf8"));\n',
         (s_mix,)),
        ('createHmac Buffer.from hex',
         f'const hmac = crypto.createHmac("sha256", Buffer.from("{s_hex}", "hex"));\n',
         'const hmac = crypto.createHmac("sha256", Buffer.from("<redacted:secret>", "hex"));\n',
         (s_hex,)),
        ('createHmac new Buffer',
         f'const hmac = crypto.createHmac("sha256", new Buffer("{s_mix}"));\n',
         'const hmac = crypto.createHmac("sha256", new Buffer("<redacted:secret>"));\n',
         (s_mix,)),
        ('createHmac TextEncoder encode',
         f'const hmac = crypto.createHmac("sha256", new TextEncoder().encode("{s_mix}"));\n',
         'const hmac = crypto.createHmac("sha256", new TextEncoder().encode("<redacted:secret>"));\n',
         (s_mix,)),
        ('createHmac fallback + Buffer.from',
         f'const hmac = crypto.createHmac("sha256", process.env.KEY || Buffer.from("{s_mix}", "utf8"));\n',
         'const hmac = crypto.createHmac("sha256", process.env.KEY || Buffer.from("<redacted:secret>", "utf8"));\n',
         (s_mix,)),
        ('createHmac parenthesized fallback',
         f'const hmac = crypto.createHmac("sha256", (process.env.CDN_SIGNING_KEY ?? "{s_mix}"));\n',
         'const hmac = crypto.createHmac("sha256", (process.env.CDN_SIGNING_KEY ?? "<redacted:secret>"));\n',
         (s_mix,)),
        ('createHmac optional chaining fallback',
         f'const hmac = crypto.createHmac("sha256", cfg?.cdn?.signingKey || "{s_mix}");\n',
         'const hmac = crypto.createHmac("sha256", cfg?.cdn?.signingKey || "<redacted:secret>");\n',
         (s_mix,)),
        ('createHmac chained .update preserved',
         f'crypto.createHmac("sha256", "{s_mix}").update("public-msg").digest("hex")\n',
         'crypto.createHmac("sha256", "<redacted:secret>").update("public-msg").digest("hex")\n',
         (s_mix,)),
        ('two createHmac calls same line',
         f'const a = createHmac("sha256", "{p1}"); const b = createHmac("sha256", "{p2}");\n',
         'const a = createHmac("sha256", "<redacted:secret>"); const b = createHmac("sha256", "<redacted:secret>");\n',
         (p1, p2)),
        ('createCipheriv',
         f'const c = crypto.createCipheriv("aes-256-gcm", "{s_hex}", iv);\n',
         'const c = crypto.createCipheriv("aes-256-gcm", "<redacted:secret>", iv);\n',
         (s_hex,)),
        ('createDecipheriv Buffer.from',
         f'const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from("{s_hex}", "hex"), iv);\n',
         'const d = crypto.createDecipheriv("aes-256-cbc", Buffer.from("<redacted:secret>", "hex"), iv);\n',
         (s_hex,)),
        ('createCipher',
         f'const c = crypto.createCipher("aes-256-cbc", "{s_mix}");\n',
         'const c = crypto.createCipher("aes-256-cbc", "<redacted:secret>");\n',
         (s_mix,)),
        ('createSecretKey Buffer.from',
         f'const material = crypto.createSecretKey(Buffer.from("{s_mix}", "utf8"));\n',
         'const material = crypto.createSecretKey(Buffer.from("<redacted:secret>", "utf8"));\n',
         (s_mix,)),
        ('jwt.sign with options',
         f'jwt.sign(payload, "{s_mix}", {{ expiresIn: "1h" }})\n',
         'jwt.sign(payload, "<redacted:secret>", { expiresIn: "1h" })\n',
         (s_mix,)),
        ('jwt.sign with object literal payload',
         f'jwt.sign({{ userId: 1, role: "admin" }}, "{s_mix}")\n',
         'jwt.sign({ userId: 1, role: "admin" }, "<redacted:secret>")\n',
         (s_mix,)),
        ('jwt.verify',
         f'jwt.verify(tok, "{s_mix}")\n',
         'jwt.verify(tok, "<redacted:secret>")\n',
         (s_mix,)),
        ('CryptoJS.HmacSHA256',
         f'CryptoJS.HmacSHA256(message, "{s_mix}")\n',
         'CryptoJS.HmacSHA256(message, "<redacted:secret>")\n',
         (s_mix,)),
        ('CryptoJS.AES.encrypt',
         f'CryptoJS.AES.encrypt(msg, "{s_mix}")\n',
         'CryptoJS.AES.encrypt(msg, "<redacted:secret>")\n',
         (s_mix,)),
        ('Python hmac.new bytes',
         f'hmac.new(b"{s_mix}", msg, hashlib.sha256)\n',
         'hmac.new(b"<redacted:secret>", msg, hashlib.sha256)\n',
         (s_mix,)),
        ('Python hmac.digest bytes',
         f"hmac.digest(b'{s_mix}', msg, 'sha256')\n",
         "hmac.digest(b'<redacted:secret>', msg, 'sha256')\n",
         (s_mix,)),
        ('Go hmac.New []byte',
         f'mac := hmac.New(sha256.New, []byte("{s_mix}"))\n',
         'mac := hmac.New(sha256.New, []byte("<redacted:secret>"))\n',
         (s_mix,)),
        ('Java SecretKeySpec',
         f'new SecretKeySpec("{s_mix}".getBytes("UTF-8"), "HmacSHA256")\n',
         'new SecretKeySpec("<redacted:secret>".getBytes("UTF-8"), "HmacSHA256")\n',
         (s_mix,)),
        ('Java PBEKeySpec',
         f'new PBEKeySpec("{s_mix}".toCharArray(), salt, 65536, 256)\n',
         'new PBEKeySpec("<redacted:secret>".toCharArray(), salt, 65536, 256)\n',
         (s_mix,)),
        ('PHP hash_hmac',
         f'hash_hmac("sha256", $data, "{s_mix}")\n',
         'hash_hmac("sha256", $data, "<redacted:secret>")\n',
         (s_mix,)),
        ('grep -n prefix',
         f'app/utils/get_url.ts:16:  const hmac = crypto.createHmac("sha256", "{s_mix}");\n',
         'app/utils/get_url.ts:16:  const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
         (s_mix,)),
        ('unified diff single line',
         f'-  const hmac = crypto.createHmac("sha256", "{s_mix}");\n+  const hmac = crypto.createHmac("sha256", CDN_SIGNING_KEY);\n',
         '-  const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n+  const hmac = crypto.createHmac("sha256", CDN_SIGNING_KEY);\n',
         (s_mix,)),
        ('multiline createHmac',
         f'const hmac = crypto.createHmac(\n  "sha256",\n  "{s_mix}"\n);\n',
         'const hmac = crypto.createHmac(\n  "sha256",\n  "<redacted:secret>"\n);\n',
         (s_mix,)),
        ('multiline createHmac arg1 on first line with Buffer.from',
         f'const hmac = crypto.createHmac("sha256",\n  Buffer.from("{s_mix}", "utf8")\n);\n',
         'const hmac = crypto.createHmac("sha256",\n  Buffer.from("<redacted:secret>", "utf8")\n);\n',
         (s_mix,)),
        ('multiline createCipheriv',
         f'const c = crypto.createCipheriv(\n  "aes-256-cbc",\n  "{s_hex}",\n  iv\n);\n',
         'const c = crypto.createCipheriv(\n  "aes-256-cbc",\n  "<redacted:secret>",\n  iv\n);\n',
         (s_hex,)),
        ('multiline unified diff replacement',
         f' const hmac = crypto.createHmac(\n   "sha256",\n-  "{s_mix}",\n+  "{s_hex}",\n );\n',
         ' const hmac = crypto.createHmac(\n   "sha256",\n-  "<redacted:secret>",\n+  "<redacted:secret>",\n );\n',
         (s_mix, s_hex)),
        ('multiline concat across lines',
         f'const hmac = crypto.createHmac(\n  "sha256",\n  "{p1}"\n  + "{p2}"\n);\n',
         'const hmac = crypto.createHmac(\n  "sha256",\n  "<redacted:secret>"\n  + "<redacted:secret>"\n);\n',
         (p1, p2)),
        ('multiline || fallback across lines',
         f'const hmac = crypto.createHmac(\n  "sha256",\n  process.env.CDN_SIGNING_KEY\n  || "{s_mix}"\n);\n',
         'const hmac = crypto.createHmac(\n  "sha256",\n  process.env.CDN_SIGNING_KEY\n  || "<redacted:secret>"\n);\n',
         (s_mix,)),
        ('jwt.sign nested object payload',
         f'jwt.sign({{user: {{id: 1}}}}, "{s_mix}")\n',
         'jwt.sign({user: {id: 1}}, "<redacted:secret>")\n',
         (s_mix,)),
        ('jwt.sign nested call payload',
         f'jwt.sign(buildPayload(getUser()), "{s_mix}")\n',
         'jwt.sign(buildPayload(getUser()), "<redacted:secret>")\n',
         (s_mix,)),
        ('createHmac inline block comment',
         f'crypto.createHmac("sha256", /* shared */ "{s_mix}")\n',
         'crypto.createHmac("sha256", /* shared */ "<redacted:secret>")\n',
         (s_mix,)),
        ('createHmac inline comment with parens and comma',
         f'crypto.createHmac("sha256", /* legacy (v1, key) */ "{s_mix}")\n',
         'crypto.createHmac("sha256", /* legacy (v1, key) */ "<redacted:secret>")\n',
         (s_mix,)),
        ('multiline Buffer.from wrapper with chained update',
         f'crypto.createHmac("sha256", Buffer.from(\n  "{s_mix}", "hex")).update("public")\n',
         'crypto.createHmac("sha256", Buffer.from(\n  "<redacted:secret>", "hex")).update("public")\n',
         (s_mix,)),
        ('multiline Buffer.from unified diff',
         f' crypto.createHmac("sha256", Buffer.from(\n-  "{s_mix}", "hex"))\n+  "{s_hex}", "hex"))\n',
         ' crypto.createHmac("sha256", Buffer.from(\n-  "<redacted:secret>", "hex"))\n+  "<redacted:secret>", "hex"))\n',
         (s_mix, s_hex)),
        ('multiline Buffer.from deleted diff',
         f'-crypto.createHmac("sha256", Buffer.from(\n-  "{s_mix}", "hex"))\n+crypto.createHmac("sha256", CDN_SIGNING_KEY)\n',
         '-crypto.createHmac("sha256", Buffer.from(\n-  "<redacted:secret>", "hex"))\n+crypto.createHmac("sha256", CDN_SIGNING_KEY)\n',
         (s_mix,)),
        ('multiline createSecretKey Buffer.from',
         f'crypto.createSecretKey(Buffer.from(\n  "{s_mix}", "utf8"))\n',
         'crypto.createSecretKey(Buffer.from(\n  "<redacted:secret>", "utf8"))\n',
         (s_mix,)),
        ('multiline Buffer.from with inline comment',
         f'crypto.createHmac("sha256", Buffer.from(\n  /* key */ "{s_mix}",\n  "hex"))\n',
         'crypto.createHmac("sha256", Buffer.from(\n  /* key */ "<redacted:secret>",\n  "hex"))\n',
         (s_mix,)),
        ('multiline TextEncoder encode wrapper',
         f'crypto.createHmac("sha256", new TextEncoder().encode(\n  "{s_mix}"))\n',
         'crypto.createHmac("sha256", new TextEncoder().encode(\n  "<redacted:secret>"))\n',
         (s_mix,)),
    ]
    for label, source, expected, secrets in must_mask:
        res = run(source)
        check(res.returncode == 0 and res.stdout == expected, f'positional crypto {label}')
        for sec in secrets:
            check(sec not in res.stdout, f'positional crypto {label} removed')
        check(run(res.stdout).stdout == res.stdout, f'positional crypto {label} idempotent')

    wrapped = json.dumps({'stdout': f'const hmac = crypto.createHmac("sha256", "{s_mix}");\n'}) + '\n'
    wrapped_res = run(wrapped)
    check(wrapped_res.returncode == 0 and s_mix not in wrapped_res.stdout
          and json.loads(wrapped_res.stdout)['stdout'] == 'const hmac = crypto.createHmac("sha256", "<redacted:secret>");\n',
          'JSON-serialized positional crypto masked')

    with tempfile.TemporaryDirectory(prefix='redact-pos-') as directory:
        path = Path(directory) / 'get_url.ts'
        path.write_text(f'const hmac = crypto.createHmac(\n  "sha256",\n  "{s_mix}"\n);\n', encoding='utf-8')
        found = subprocess.run(['safe-grep', 'Ab1\\$', str(path)], capture_output=True, text=True, env=env)
        check(found.returncode == 0 and s_mix not in found.stdout
              and found.stdout == f'{path}:3:  "<redacted:secret>"\n',
              'safe-grep masks multiline positional crypto body-only match')
        buf_path = Path(directory) / 'buf.ts'
        buf_path.write_text(f'crypto.createHmac("sha256", Buffer.from(\n  "{s_mix}", "hex")).update("public")\n',
                            encoding='utf-8')
        buf_found = subprocess.run(['safe-grep', 'Ab1\\$', str(buf_path)], capture_output=True, text=True, env=env)
        check(buf_found.returncode == 0 and s_mix not in buf_found.stdout
              and buf_found.stdout == f'{buf_path}:2:  "<redacted:secret>", "hex")).update("public")\n',
              'safe-grep masks multiline Buffer.from body-only match')

    ordinary = [
        '  const hmac = crypto.createHmac("sha256", CDN_SIGNING_KEY);\n',
        '  const hmac = crypto.createHmac("sha256", key);\n',
        '  const key = createHmac("sha256", root).update("public-domain-label").digest();\n',
        '  const key = createHmac("sha256", root).update(a + "public-suffix").digest("hex");\n',
        '  createHmac("sha256", encryptionKey());\n',
        '  crypto.createHmac("sha256", loadKey(\n    "public-name", "hex"));\n',
        '  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);\n',
        '  const hash = crypto.createHash("sha256").update("public-data").digest("hex");\n',
        '  const signer = crypto.createSign("RSA-SHA256").update("public-data");\n',
        '  jwt.sign(payload, JWT_SECRET, { expiresIn: "1h" });\n',
        '  jwt.sign(payloadForAuthenticatedUser, signingKey, {algorithm: "HS256"});\n',
        '  jwt.sign(' + 'a' * 200 + ', signingKey, {algorithm: "HS256"});\n',
        '  createHmac("sha256", ' + '?' * 80 + 'signingKey);\n',
        '  jwt.sign({ ...payload, nodeMqPurpose: "export" }, JWT_SECRET, { expiresIn: "1h" });\n',
        '  jwt.verify(tok, publicKey, { algorithms: ["RS256"] });\n',
        '  hmac.new(secret_var, b"public-message", hashlib.sha256)\n',
        '  hmac.New(sha256.New, keyBytes)\n',
        '  new SecretKeySpec(keyBytes, "HmacSHA256")\n',
        '  hash_hmac("sha256", "public-data", $secretKey)\n',
        'const hmac = crypto.createHmac(\n  "sha256",\n  CDN_SIGNING_KEY\n).update("public-label");\n',
        'commit 0da5b59abd8c8d34e91b2f9bce282dc1d379ef4a\n',
        'digest=sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n',
        'task alert562-fu-4001-g3242-t1\n',
        'const digest = "0123456789abcdef0123456789abcdef";\n',
        'ERROR: truncated createHmac(\n  "request_id": "abc12345",\n  "user": "alice"\n',
    ]
    for source in ordinary:
        check(run(source).stdout == source, f'positional crypto ordinary preserved: {source.strip()[:50]}')

    # Regression guard against exponential backtracking (must finish well under 1s).
    backtrack_source = (
        'jwt.sign(payloadForAuthenticatedUser, signingKey, {algorithm: "HS256"})\n'
        + 'jwt.sign(' + 'a' * 200 + ', signingKey, {algorithm: "HS256"})\n'
        + 'createHmac("sha256", ' + '?' * 120 + 'signingKey)\n'
    )
    t0 = time.monotonic()
    bt_res = subprocess.run(['redact'], input=backtrack_source, text=True,
                            capture_output=True, env=env, timeout=2.0)
    bt_elapsed = time.monotonic() - t0
    check(bt_res.returncode == 0 and bt_res.stdout == backtrack_source and bt_elapsed < 1.0,
          'positional crypto backtracking regression stays under 1s')

    # git grep -A / -n -A prefixed Kubernetes YAML env and config context lines
    hex48 = '0123456789abcdef' * 3
    git_grep_cases = [
        ('git grep -A both context dash',
         f'a1b2c3d:k8s/fe-api/deploy-prod.yaml-        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         f'a1b2c3d:k8s/fe-api/deploy-prod.yaml-          value: "{hex48}"\n',
         'a1b2c3d:k8s/fe-api/deploy-prod.yaml-        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         'a1b2c3d:k8s/fe-api/deploy-prod.yaml-          value: "<redacted:env>"\n'),
        ('git grep -A match then context',
         f'a1b2c3d:k8s/fe-api/deploy-prod.yaml:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         f'a1b2c3d:k8s/fe-api/deploy-prod.yaml-          value: "{hex48}"\n',
         'a1b2c3d:k8s/fe-api/deploy-prod.yaml:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         'a1b2c3d:k8s/fe-api/deploy-prod.yaml-          value: "<redacted:env>"\n'),
        ('git grep -n -A full sha',
         f'777c3a2bfc1b7442845578b41741ec386ede0bba:k8s/fe-api/deploy.yaml:42:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         f'777c3a2bfc1b7442845578b41741ec386ede0bba:k8s/fe-api/deploy.yaml-43-          value: "{hex48}"\n',
         '777c3a2bfc1b7442845578b41741ec386ede0bba:k8s/fe-api/deploy.yaml:42:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         '777c3a2bfc1b7442845578b41741ec386ede0bba:k8s/fe-api/deploy.yaml-43-          value: "<redacted:env>"\n'),
        ('git grep -A root file with branch ref',
         f'origin/master-oversea:deploy.yaml-        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         f'origin/master-oversea:deploy.yaml-          value: "{hex48}"\n',
         'origin/master-oversea:deploy.yaml-        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         'origin/master-oversea:deploy.yaml-          value: "<redacted:env>"\n'),
        ('working tree git grep -A',
         f'k8s/fe-api/deploy-prod.yaml:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         f'k8s/fe-api/deploy-prod.yaml-          value: "{hex48}"\n',
         'k8s/fe-api/deploy-prod.yaml:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         'k8s/fe-api/deploy-prod.yaml-          value: "<redacted:env>"\n'),
        ('working tree git grep -n -A',
         f'k8s/fe-api/deploy-prod.yaml:5:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         f'k8s/fe-api/deploy-prod.yaml-6-          value: "{hex48}"\n',
         'k8s/fe-api/deploy-prod.yaml:5:        - name: SPACE_RECLAIM_DELETE_GATE_KEY\n'
         'k8s/fe-api/deploy-prod.yaml-6-          value: "<redacted:env>"\n'),
        ('git grep -A unindented sensitive key',
         f'a1b2c3d:k8s/deploy-prod.yaml-password: "{s_mix}"\n',
         'a1b2c3d:k8s/deploy-prod.yaml-password: "<redacted:password>"\n'),
        ('git grep -A Secret manifest',
         f'a1b2c3d:k8s/secret.yaml-kind: Secret\n'
         f'a1b2c3d:k8s/secret.yaml-data:\n'
         f'a1b2c3d:k8s/secret.yaml-  opaque: "{hex48}"\n',
         'a1b2c3d:k8s/secret.yaml-kind: Secret\n'
         'a1b2c3d:k8s/secret.yaml-data:\n'
         'a1b2c3d:k8s/secret.yaml-  opaque: "<redacted:secret>"\n'),
        ('dotted key and slash annotation still masked',
         f'db.password: "{s_mix}"\nexample.com/token: "{s_mix}"\n',
         'db.password: "<redacted:password>"\nexample.com/token: "<redacted:token>"\n'),
    ]
    for label, source, expected in git_grep_cases:
        res = run(source)
        check(res.returncode == 0 and res.stdout == expected and hex48 not in res.stdout and s_mix not in res.stdout,
              f'git grep {label}')
        check(run(res.stdout).stdout == res.stdout, f'git grep {label} idempotent')
    git_grep_ordinary = (
        'a1b2c3d:k8s/fe-api/deploy-prod.yaml-        - name: TASK_MODE\n'
        'a1b2c3d:k8s/fe-api/deploy-prod.yaml-          value: "scheduled"\n'
    )
    check(run(git_grep_ordinary).stdout == git_grep_ordinary, 'git grep non-sensitive env preserved')


def main():
    check_edge_literals()
    check_positional_crypto()
    secret = 'fake' + '-value-for-redaction'
    check_credentials(secret)
    check_numbered_and_serialized_config()
    check_multiline_json_secret()
    for text in ('accessKeyId: "' + secret + '",',
                 'password: process.env.PASSWORD ?? "' + secret + '",',
                 'password: process.env.PASSWORD || "' + secret + '",'):
        check(secret not in run(text).stdout, 'camel-case access key and fallback masked')
    check(run('label: value ?? "visible"').stdout == 'label: value ?? "visible"',
          'ordinary fallback preserved')
    keys = ['password', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'api_key',
            'access_key', 'private_key', 'credential', 'auth']
    lines = []
    for key in keys:
        for name in (key, 'PREFIX_' + key.upper()):
            lines.extend([name + '=' + secret, '"' + name + '": "' + secret + '",',
                          name + ": '" + secret + "'"])
    for scheme in ('redis', 'rediss', 'amqp', 'amqps', 'postgres', 'postgresql',
                   'mysql', 'mongodb', 'mongodb+srv', 'https'):
        lines.append(scheme + '://' + 'fake-user' + ':' + secret + '@localhost/db')
    for key, kind in (
            ('password', 'password'), ('PASSWD', 'passwd'), ('SeCrEt', 'secret'),
            ('TOKEN', 'token'), ('apiKey', 'api-key'), ('aCCESSkEY', 'accesskey'),
            ('privateKey', 'private-key'), ('redis-password', 'password'),
            ('cfg:dbPassword', 'password'), ('dbPaSSword', 'password'),
            ('redis-pAsSwOrD', 'password'), ('auth:token', 'token')):
        prefix = f'<server><{key} label="before > after">'
        suffix = f'</{key}><id>visible</id></server>'
        expected = prefix + f'&lt;redacted:{kind}&gt;' + suffix
        check(run(prefix + secret + suffix).stdout == expected, 'XML scalar masked and tags preserved')
        check(run(expected).stdout == expected, 'XML redaction idempotent')

    xml = '<privateKey\r\n label="before\r\n > after">\r\n  <![CDATA[' + secret
    xml += '</privateKey>\r\n  ' + secret + ']]>\r\n</privateKey>\r\n'
    expected = '<privateKey\r\n label="before\r\n > after">\r\n  &lt;redacted:private-key&gt;\r\n'
    expected += '  &lt;redacted:private-key&gt;\r\n</privateKey>\r\n'
    got = subprocess.run(['redact'], input=xml.encode(), capture_output=True, env=env)
    check(got.stdout == expected.encode(), 'XML multiline attributes and CDATA retain CRLF and indentation')
    ordinary_xml = '<password/><token /> <password></password><tokenizer>visible</tokenizer>'
    check(run(ordinary_xml).stdout == ordinary_xml, 'empty and unrelated XML elements preserved')
    both = '<password>' + secret + '</password><token>' + secret + '</token>'
    check(run(both).stdout == '<password>&lt;redacted:password&gt;</password>'
          '<token>&lt;redacted:token&gt;</token>', 'adjacent XML elements masked independently')
    for ordinary in ('<doc><!-- <password> --><id>visible</id></doc>',
                     '<doc><![CDATA[<token>]]><id>visible</id></doc>',
                     '<doc><passwordPolicy>visible</passwordPolicy><tokenCount>3</tokenCount></doc>'):
        check(run(ordinary).stdout == ordinary, 'XML non-elements and unrelated names preserved')
    password_mask = '&lt;redacted:password&gt;'
    token_mask = '&lt;redacted:token&gt;'
    for body in ('<!-- </password> -->', '<?example </password> ?>', '<![CDATA[</password>]]>'):
        xml = '<password>' + body + secret + '</password><id>visible</id>'
        check(run(xml).stdout == '<password>' + password_mask + '</password><id>visible</id>',
              'XML literal close tag cannot expose the remaining value')
    xml = '<token><token>' + secret + '</token>' + secret + '</token><id>visible</id>'
    check(run(xml).stdout == xml.replace(secret, token_mask), 'XML nested same-name tags remain balanced')
    xml = '<password><value>' + secret + '</value></password\n  ><id>visible</id>'
    check(run(xml).stdout == xml.replace(secret, password_mask), 'XML nested value and multiline close')
    xml = '<credentials><username>visible</username><password>' + secret + '</password></credentials>'
    check(run(xml).stdout == xml.replace(secret, password_mask), 'XML credential fields masked independently')
    xml = '<auth:token>' + secret + '</auth:token> password=' + secret
    check(run(xml).stdout == '<auth:token>' + token_mask + '</auth:token> password=<redacted:password>',
          'XML namespace does not consume an adjacent assignment')
    with tempfile.TemporaryDirectory() as temp:
        settings = Path(temp) / 'settings.xml'
        settings.write_text('<password>\n  ' + secret + '\n</password>\n')
        result = run('', '--grep', 'fake', str(settings))
        check(result.returncode == 0 and result.stdout == f'{settings}:2:  &lt;redacted:password&gt;\n',
              'safe-grep masks independently matched XML body line')

    database_schemes = ('redis', 'rediss', 'amqp', 'amqps', 'postgres', 'postgresql',
                        'mysql', 'mongodb', 'mongodb+srv')
    for scheme in database_schemes:
        for username in ('', 'fake-user'):
            for password in (secret, 'fake%25value', 'fake%40value', 'fake%25%40value'):
                prefix = scheme + '://' + username + ':'
                url = prefix + password + '@localhost:6379/db'
                check(run(url).stdout == prefix + '<redacted:password>@localhost:6379/db',
                      'database URL password masked with authority preserved')
    for key in ('tm_ks', 'SERVICE_KS', 'keys', 'API_KEYS', 'privateKey', 'encodingKey',
                'corpSecret', 'appKey', 'webhookSecret', 'serperKey', 'boChaKey'):
        for text in (key + '=' + secret, '"' + key + '": "' + secret + '"',
                     key + ": env." + key + " ?? '" + secret + "'"):
            check(secret not in run(text).stdout, 'additional sensitive key masked: ' + key)
    for scheme in (*database_schemes, 'http', 'https'):
        prefix = 'const endpoint = "' + scheme + '://fake-user:'
        suffix = '@example.test:1234/service";'
        result = run(prefix + 'fake:p%40ss@word' + suffix).stdout
        check(result == prefix + '<redacted:password>' + suffix, 'embedded URL keeps username and endpoint')
        check(run(result).stdout == result, 'embedded URL redaction idempotent')
    yaml_cases = []
    for key in ('SECRET', 'KEY', 'TOKEN', 'PASSWORD', 'PWD', 'HEADERS', 'AUTH', 'CREDENTIAL', 'AK', 'SK', 'TM_KS'):
        yaml_cases.append(('  - name: "TEST_' + key + '" # synthetic\n    value: "' + secret + '"\n',
                           '  - name: "TEST_' + key + '" # synthetic\n    value: "<redacted:env>"\n'))
    # A filtered deployment diff dropped the name and kept two removed values.
    fake = 'FakeExampleForTestingOnly12345'
    for sign in ('-', '+'):
        prefix = sign + '              '
        yaml_cases.extend([
            (prefix + 'value: <redacted:secret>\n' + prefix + 'value: ' + fake,
             prefix + 'value: <redacted:env>\n' + prefix + 'value: <redacted:env>'),
            (sign + "  - 'name': 'TEST_SECRET'\n" + sign + '    "value": "' + fake + '"',
             sign + "  - 'name': 'TEST_SECRET'\n" + sign + '    "value": "<redacted:env>"'),
            (sign + '  - name: TASK_MODE\n' + sign + '    value: scheduled',) * 2,
        ])
    for header in ('|-', '>+', '', '|2 # comment'):
        source = ('- name: TEST_SECRET\n  # note\n\n  value: ' + header +
                  '\n    firstPart\n    lastPart\n- name: MODE\n  value: visible')
        yaml_cases.append((source, source.replace('firstPart', '<redacted:env>')
                           .replace('lastPart', '<redacted:env>')))
    yaml_cases.append(("-  value: 'first\n+  value: >-\n-    last'\n+    other\n next: ok",
                       "-  value: '<redacted:env>'\n+  value: >-\n-    <redacted:env>\n"
                       "+    <redacted:env>\n next: ok"))
    yaml_cases.extend([
        ("-  - name: OLD_TOKEN\n+  - name: NEW_TOKEN\n-    value: " + secret +
         "\n+    value: '" + secret + "'",
         "-  - name: OLD_TOKEN\n+  - name: NEW_TOKEN\n-    value: <redacted:env>\n+    value: '<redacted:env>'"),
        ("   - name: TEST_AUTH\n-    value: " + secret + "\n+    value: " + secret,
         "   - name: TEST_AUTH\n-    value: <redacted:env>\n+    value: <redacted:env>"),
        ("-  - name: TEST_SK\n+  - name: TASK_MODE\n     value: " + secret,
         "-  - name: TEST_SK\n+  - name: TASK_MODE\n     value: <redacted:env>"),
    ])
    for source, expected in yaml_cases:
        check(run(source).stdout == expected, 'YAML env scalar masked with layout preserved')
        check(run(expected).stdout == expected, 'YAML env redaction idempotent')
    yaml_crlf = subprocess.run(['redact'], input=yaml_cases[0][0].replace('\n', '\r\n').encode(),
                               capture_output=True, env=env)
    check(yaml_crlf.stdout == yaml_cases[0][1].replace('\n', '\r\n').encode(), 'YAML CRLF bytes preserved')
    ordinary_code = '\n'.join([
        'const list = Object.keys(record);', 'const workerTasks = createTasks();', 'monkeys = 2',
        'url = "https://example.test:8443/users/person@example.test"',
        'url = "https://fake-user@example.test/"',
        '["https://example.test:8443","person@example.test"]',
        '  - name: TASK_MODE', '    value: scheduled',
        '  - name: BREAK_ON_ERROR', '    value: false',
        '  - name: TEST_SECRET', '    valueFrom:', '      secretKeyRef:', '        name: source',
        '  - name: PUBLIC_LABEL', '    value: visible',
    ])
    check(run(ordinary_code).stdout == ordinary_code, 'ordinary code, URL and YAML preserved byte-for-byte')
    review_cases = (
        '-tm_ks=' + secret, '-API_KEYS=' + secret, '-keys=' + secret,
        'config.keys = "' + secret + '"', 'config.aliyun.tm_ks = "' + secret + '"',
        'app.aliyun.tm_ks=' + secret, "config.keys = appInfo.name + '_" + secret + "';",
        'config.keys = `${appInfo.name}_' + secret + '`;',
        'huoshan: { ak: "' + secret + '", sk: "' + secret + '" }',
        'HUOSHAN_SK=' + secret, 'COS_SK=' + secret,
        'const cfg = {"tm_ks": "' + secret + '"};',
        'const cfg={"tm_ks":"' + secret + '"};',
        '''SPACE_RECLAIM_VECTOR_HEADERS='{"api-key":"''' + secret + '"}\'',
        'OTEL_RESOURCE_ATTRIBUTES="service.name=ai,token=' + secret + '"',
        'env: PASSWORD=' + secret,
        'cmd="myapp --password=' + secret + ' --token=' + secret + '"',
        'const url = "https://es.test:9200/?password=' + secret + '&mode=read";',
        'https://es.test:9200/?password=' + secret + '&mode=read',
        'curl -H "X-Api-Key: ' + secret + '" -H "Authorization: Basic ' + secret + '"',
        '{"type":"output","text":"password=' + secret + '"}',
        '{"name":"SPACE_RECLAIM_DELETE_GATE_KEY","value":"' + 'ab' * 24 + '"}',
        '{\n  "name": "SPACE_RECLAIM_DELETE_GATE_KEY",\n  "value": "' + secret + '",\n  "extra": true\n}',
        '- { name: TEST_SECRET, value: "' + secret + '" }',
        '- name: MY_SECRET\n  # synthetic comment\n  value: ' + secret,
        '- name: x-api-key\n  value: ' + secret,
    )
    for index, source in enumerate(review_cases):
        result = run(source)
        check(result.returncode == 0 and secret not in result.stdout and 'ab' * 24 not in result.stdout
              and '<redacted:' in result.stdout, f'review sensitive fixture {index + 1} masked')
        check(run(result.stdout).stdout == result.stdout, f'review sensitive fixture {index + 1} idempotent')
    check(run(review_cases[17]).stdout.endswith('&mode=read";'), 'query neighbors preserved')
    check(run(review_cases[21]).stdout.endswith('"<redacted:env>"}'), 'inline env JSON structure preserved')
    check(run(review_cases[22]).stdout.endswith('"<redacted:env>",\n  "extra": true\n}'),
          'multiline env JSON structure preserved')
    review_ordinary = (
        "['https://example.test:8443','person@example.test']",
        "{url:'https://example.test',email:'person@example.test'}",
        '[`https://example.test:8443`,`person@example.test`]',
        '<https://example.test:8443>,<person@example.test>',
        'const list = Object.keys(record);', 'monkeys = 2', 'workerTasks = 3',
        'TASK_MODE=scheduled', 'BREAK_ON_ERROR=false', 'DISK_SIZE=32', 'MASK_LEVEL=low',
        'headers = {"Content-Type": "application/json"}',
        '{"name": "TASK_MODE", "value": "scheduled"}',
        r'SPACE_RECLAIM_VECTOR_HEADERS="{\"api-key\":\"' + secret + r'\"}"',
    )
    for index, source in enumerate(review_ordinary):
        check(run(source).stdout == source, f'review ordinary fixture {index + 1} preserved')
    for quote in ('', '"', "'", chr(96)):
        for prefix in ('', '+', '-'):
            source = prefix + quote + 'amqps://fake-user:fake@pass@example.test/v' + quote
            expected = prefix + quote + 'amqps://fake-user:<redacted:password>@example.test/v' + quote
            check(run(source).stdout == expected, 'URI authority credential across delimiters')
            check(run(expected).stdout == expected, 'URI authority idempotent across delimiters')
    aws = ['AKIA' + 'FAKE000000000000', 'ASIA' + 'FAKE000000000000']
    cloud_ids = [(prefix + 'Fake0000000000000000', kind)
                 for prefix, kind in [('LTAI', 'aliyun_access_key'), ('AKID', 'tencent_secret_id')]]
    cloud_ids += [(value, 'aws_access_key') for value in aws]
    for value, kind in cloud_ids:
        for prefix, suffix in [('', ''), ('error: ', ' invalid'),
                               ('{"AccessKeyId":"', '"}'),
                               ('AccessKeyId=', '&Action=GetCallerIdentity'),
                               ('AccessKeyId%3D', '%26Action%3DGetCallerIdentity'),
                               ('AccessKeyId%3d', '%26Action%3dGetCallerIdentity')]:
            check(run(prefix + value + suffix).stdout ==
                  prefix + '<redacted:' + kind + '>' + suffix,
                  'cloud key masked with surrounding structure preserved')
        for ordinary_value in ('word' + value, value[:4] + 'ordinary'):
            check(run(ordinary_value).stdout == ordinary_value, 'cloud-like ordinary word preserved')
    redis_secret = 'fake' + '-redis-pass'
    redis_cases = [
        ('requirepass ' + redis_secret, 'requirepass <redacted:password>'),
        ('  REQUIREPASS "' + redis_secret + ' x"', '  REQUIREPASS "<redacted:password>"'),
        ('requirepass=' + redis_secret, 'requirepass=<redacted:requirepass>'),
        ('requirepass: ' + redis_secret, 'requirepass: <redacted:requirepass>'),
        ('masterauth ' + redis_secret, 'masterauth <redacted:password>'),
        ('REDIS_PASS=' + redis_secret, 'REDIS_PASS=<redacted:redis_pass>'),
        ('sentinel auth-pass mymaster ' + redis_secret, 'sentinel auth-pass mymaster <redacted:password>'),
        ('SENTINEL SET mymaster auth-pass ' + redis_secret, 'SENTINEL SET mymaster auth-pass <redacted:password>'),
        ('tls-key-file-pass ' + redis_secret, 'tls-key-file-pass <redacted:password>'),
        ('CONFIG SET requirepass ' + redis_secret, 'CONFIG SET requirepass <redacted:password>'),
        ('redis-server --requirepass ' + redis_secret, 'redis-server --requirepass <redacted:password>'),
        ('user alice on >' + redis_secret + ' ~* +@all', 'user alice on ><redacted:password> ~* +@all'),
        ('user bob on #' + 'ab' * 32 + ' ~* +@all', 'user bob on #<redacted:password_hash> ~* +@all'),
        ('ACL SETUSER alice on >' + redis_secret + ' <old-' + redis_secret,
         'ACL SETUSER alice on ><redacted:password> <<redacted:password>'),
        ('AUTH ' + redis_secret, 'AUTH <redacted:password>'),
        ('AUTH fake-user ' + redis_secret, 'AUTH fake-user <redacted:password>'),
        ('127.0.0.1:6379> auth "' + redis_secret + '"', '127.0.0.1:6379> auth "<redacted:password>"'),
        ('redis-cli -h cache -a ' + redis_secret + ' --no-auth-warning',
         'redis-cli -h cache -a <redacted:password> --no-auth-warning'),
        ("redis-cli -a '" + redis_secret + "' ping", "redis-cli -a '<redacted:password>' ping"),
        ('redis-cli --user fake-user --pass=' + redis_secret, 'redis-cli --user fake-user --pass=<redacted:password>'),
        ('redis-benchmark -a ' + redis_secret + ' -n 10', 'redis-benchmark -a <redacted:password> -n 10'),
    ]
    for source, expected in redis_cases:
        got = run(source + '\n').stdout
        check(got == expected + '\n', 'redis credential masked: ' + expected)
        check(redis_secret not in got and 'old-' + redis_secret not in got, 'redis credential removed')
        check(run(got).stdout == got, 'redis redaction idempotent')
    redis_ordinary = '\n'.join([
        'ls -a /tmp', 'tar -a file.tar', 'grep -a pattern file', 'user alice logged in',
        'user alice on ~* +@all nopass', 'port 6379', 'maxmemory 256mb', 'requirepass', 'masterauth',
        'redis-cli -h cache -p 6379 ping', 'redis-cli --no-auth-warning info', 'AUTH', 'auth failed for user alice',
        'bind 127.0.0.1', 'sentinel monitor mymaster 127.0.0.1 6379 2', 'ACL SETUSER alice on ~* +@all',
    ]) + '\n'
    check(run(redis_ordinary).stdout == redis_ordinary, 'redis-flavoured ordinary lines preserved byte-for-byte')
    bearer = 'fake' + '-bearer-value'
    jwt = '.'.join(['eyJ' + 'mYWtl', 'ZmFrZQ', 'ZmFrZQ'])
    random_value = ('Fake0' + 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT')
    base64_value = random_value[:16] + '/' + random_value[16:] + '='
    pem_begin = '-----BEGIN ' + 'RSA PRIVATE KEY-----'
    pem_end = '-----END ' + 'RSA PRIVATE KEY-----'
    pem_body = 'fake' + '-private-body'
    lines += aws + ['Bearer ' + bearer, jwt, random_value, base64_value,
                    pem_begin, pem_body, pem_end]
    text = '\n'.join(lines) + '\n'
    result = run(text)
    check(result.returncode == 0, 'redact exit')
    output = result.stdout
    for value in [secret, *aws, bearer, jwt, random_value, base64_value, pem_body]:
        check(value not in output, 'synthetic credential removed')
    check(len(text.splitlines()) == len(output.splitlines()), 'line count preserved')
    for key in keys:
        check(key + '=<redacted:' in output, 'assignment name preserved')
    check('https://fake-user:<redacted:password>@localhost/db' in output,
          'URL password masked')
    ordinary = '\n'.join(['PATH=/usr/local/bin:/bin', 'file=release-2026-Final.tar.gz',
                           'digest=sha256:' + 'abcdef0123456789' * 4,
                           'url=https://example.com/files/report.json',
                           'url=https://example.com:8080/path',
                           'url=https://fake-user@example.com/db', 'port=8080', '', 'tail'])
    check(run(ordinary).stdout == ordinary, 'ordinary configuration byte-for-byte')
    check(run('port=8080\r\n\r\n').stdout == 'port=8080\n\n', 'CRLF subprocess text translation')
    raw = subprocess.run(['redact'], input=b'port=8080\r\n\r\n', capture_output=True, env=env)
    check(raw.stdout == b'port=8080\r\n\r\n', 'CRLF bytes preserved')
    check(run(output).stdout == output, 'redaction idempotent')
    check(random_value not in run('opaque=' + random_value).stdout, 'random secret under unknown key')
    check(base64_value not in run('opaque=' + base64_value).stdout, 'base64 secret under unknown key')
    check(run('path=/Users/fake/ProjectA1234567890LongDirectoryName').stdout ==
          'path=/Users/fake/ProjectA1234567890LongDirectoryName', 'long ordinary path preserved')
    with tempfile.TemporaryDirectory(prefix='redact-', dir=os.environ.get('TMPDIR', '/tmp')) as directory:
        fixture = Path(directory) / 'fixture.conf'
        fixture.write_text('before=normal\n' + 'password' + '=' + secret + '\nafter=normal\n' +
                           pem_begin + '\n' + pem_body + '\n' + pem_end + '\n')
        (Path(directory) / '.env').write_text('token' + '=' + secret + '\n')
        (Path(directory) / '.gitignore').write_text('.env\n')
        hidden = subprocess.run(['safe-grep', 'token', directory], capture_output=True, text=True, env=env)
        check(hidden.returncode == 0 and '.env:1:token=<redacted:token>' in hidden.stdout
              and secret not in hidden.stdout, 'hidden ignored configuration included')
        (Path(directory) / 'redis.conf').write_text('port 6379\nrequirepass ' + redis_secret + '\n')
        redis_grep = subprocess.run(['safe-grep', 'requirepass', directory], capture_output=True, text=True, env=env)
        check(redis_grep.returncode == 0 and 'redis.conf:2:requirepass <redacted:password>' in redis_grep.stdout
              and redis_secret not in redis_grep.stdout, 'safe-grep masks redis.conf requirepass')
        grep = subprocess.run(['safe-grep', 'password|' + pem_body, directory],
                              capture_output=True, text=True, env=env)
        check(grep.returncode == 0, 'safe-grep success')
        check(secret not in grep.stdout and pem_body not in grep.stdout, 'safe-grep masked')
        check(len(grep.stdout.splitlines()) == 2, 'safe-grep zero context')
        check(':2:password=<redacted:password>' in grep.stdout, 'safe-grep line number')
        check(':5:<redacted:private_key>' in grep.stdout, 'PEM body-only match masked')
        check(subprocess.run(['safe-grep', 'absent', directory], capture_output=True, env=env).returncode == 1,
              'safe-grep no match status')
        failure = subprocess.run(['safe-grep', '[', directory], capture_output=True, text=True, env=env)
        check(failure.returncode == 2 and '[' not in failure.stderr, 'safe-grep errors suppressed')
        yaml_fixture = Path(directory) / 'env.yaml'
        yaml_fixture.write_text('  - name: TEST_HEADERS\n    value: "' + secret + '"\n')
        yaml_grep = subprocess.run(['safe-grep', '^    value:', str(yaml_fixture)],
                                   capture_output=True, text=True, env=env)
        check(yaml_grep.returncode == 0 and yaml_grep.stdout ==
              str(yaml_fixture) + ':2:    value: "<redacted:env>"\n',
              'safe-grep masks YAML value when the name does not match')
        print('假凭据输出示例（已脱敏）：')
        print('\n'.join(output.splitlines()[-10:]))
        print('普通配置输出（原样）：')
        print(ordinary)
        print('safe-grep 输出（仅命中行）：')
        print(grep.stdout, end='')
    print(f'PASS: {checks} checks')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('FAIL:', str(error) if isinstance(error, AssertionError) else type(error).__name__, '(fixture values suppressed)')
        raise SystemExit(1)
