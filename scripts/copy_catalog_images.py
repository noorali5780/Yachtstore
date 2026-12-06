import os, shutil, re

def to_slug(name):
    return re.sub(r'[^a-zA-Z0-9]+', '-', name).strip('-').lower()

catalog_src = '/opt/applications/yatchbeast/Catalog'
target_dirs = [
    '/srv/app-data/yatchbeast/frontend-source/public/catalog',
    '/srv/app-data/yatchbeast/html/catalog'
]

categories = sorted([d for d in os.listdir(catalog_src) if os.path.isdir(os.path.join(catalog_src, d))])
copied_count = 0
failed_count = 0

for cat in categories:
    cat_dir = os.path.join(catalog_src, cat)
    models = sorted([m for m in os.listdir(cat_dir) if os.path.isdir(os.path.join(cat_dir, m))])
    for m in models:
        m_dir = os.path.join(cat_dir, m)
        photos = sorted(os.listdir(m_dir))
        slug = to_slug(m)
        
        for t_dir in target_dirs:
            out_vessel_dir = os.path.join(t_dir, slug)
            os.makedirs(out_vessel_dir, exist_ok=True)
            os.chmod(out_vessel_dir, 0o755)
            for idx, p in enumerate(photos, 1):
                src_file = os.path.join(m_dir, p)
                dest_file = os.path.join(out_vessel_dir, f'{idx}.webp')
                try:
                    shutil.copyfile(src_file, dest_file)
                    os.chmod(dest_file, 0o644)
                    copied_count += 1
                except PermissionError:
                    failed_count += 1
                except Exception as e:
                    print(f'Error copying {src_file}: {e}')
                    failed_count += 1

print(f'Copy run complete: Copied: {copied_count}, Failed (permissions): {failed_count}')
