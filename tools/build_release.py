"""Generate a coherent, integrity-checked static release before deploying a delta."""
import base64, hashlib, json, re, sys
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
def build(version):
    if not re.fullmatch(r'\d+\.\d+\.\d+',version): raise ValueError('Expected X.Y.ZZZ')
    # Fail before generating a release if the HTML and chart module disagree.
    # Hash integrity alone cannot detect an accidentally restored older module.
    import subprocess
    subprocess.run(['node','--test',str(ROOT/'test_chart_data.cjs')],check=True)
    readme=ROOT/'README.md'
    readme.write_text(re.sub(r'(?m)^(# Jules Berne’s Pie Chart — v)\d+\.\d+\.\d+',r'\g<1>'+version,readme.read_text(),count=1))
    html=ROOT/'index.html'; text=html.read_text()
    old=re.search(r'<title>[^<]*v(\d+\.\d+\.\d+)</title>',text).group(1)
    text=text.replace('v'+old,'v'+version)
    text=re.sub(r'(<script\b[^>]*\bsrc="[^"?]+\?v=)\d+\.\d+\.\d+',r'\g<1>'+version,text)
    text=re.sub(r"(script\.src='\./'\+file\+'\?v=)\d+\.\d+\.\d+",r'\g<1>'+version,text)
    html.write_text(text)
    db=ROOT/'piechart-db.js'; source=db.read_text()
    source=re.sub(r"(from '\./(?:firebase-config\.js|piechart-db-sync\.mjs|piechart-local-store\.mjs))(?:\?v=\d+\.\d+\.\d+)?'",r"\g<1>?v="+version+"'",source)
    db.write_text(source)
    (ROOT/'app-version.json').write_text(json.dumps({'version':version},separators=(',',':'))+'\n')
    urls=['index.html','manifest.webmanifest','icon-192.png','icon-512.png']
    urls+=re.findall(r'<script\b[^>]*\bsrc="([^" ]+)"',text)
    urls += [name+'?v='+version for name in ['firebase-config.js','piechart-db-sync.mjs','piechart-local-store.mjs','nz-concise-2021.js','au-afcd-r3.js','usda-foundation-2026.js','nz-foodfiles-2024-fibre.js','afcd-food-groups-r3.js','fibre-groups.js']]
    inventory={url:'sha256-'+base64.b64encode(hashlib.sha256((ROOT/url.split('?')[0]).read_bytes()).digest()).decode() for url in urls}
    worker=ROOT/'piechart-sw.js'; source=worker.read_text()
    generated='// BEGIN RELEASE INVENTORY\nconst RELEASE='+json.dumps(version)+';\nconst ASSETS='+json.dumps(inventory,indent=2)+';\n// END RELEASE INVENTORY'
    worker.write_text(re.sub(r'// BEGIN RELEASE INVENTORY.*?// END RELEASE INVENTORY',lambda _:generated,source,flags=re.S))
if __name__=='__main__': build(sys.argv[1])
