import hashlib
import json
import sys
import tarfile


def main():
    entries = []
    with tarfile.open(sys.argv[1], mode='r|') as archive:
        for member in archive:
            entry = dict(
                name=member.name,
                type=member.type.decode('ascii'),
                link=member.linkname,
                size=member.size,
                mode=member.mode,
                pax=member.pax_headers,
                uid=member.uid,
                gid=member.gid,
                mtime=member.mtime,
            )
            if member.isfile():
                digest = hashlib.sha256()
                with archive.extractfile(member) as contents:
                    for chunk in iter(lambda: contents.read(65536), b''):
                        digest.update(chunk)
                entry['sha256'] = digest.hexdigest()
            entries.append(entry)
    print(json.dumps(entries))


if __name__ == '__main__':
    main()
