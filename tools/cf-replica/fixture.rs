use celld_ltx::{ltx, TXID};
use std::{env, fs, path::PathBuf};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(env::args_os().nth(1).ok_or("directory")?);
    let file = root.join("fixture.sqlite");
    let image = env::args_os().nth(2);
    if let Some(path) = &image {
        fs::copy(path, &file)?;
    } else {
        let db = rusqlite::Connection::open(&file)?;
        db.execute_batch("PRAGMA page_size=4096; CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti)); CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL); INSERT INTO tokens VALUES('fixture','original',4000000000);")?;
        drop(db);
    }
    let bytes = fs::read(&file)?;
    let pages: Vec<_> = bytes
        .chunks_exact(4096)
        .enumerate()
        .map(|(i, page)| ((i + 1) as u32, page.to_vec()))
        .collect();
    let checksum = |pages: &[(u32, Vec<u8>)]| {
        pages
            .iter()
            .fold(celld_ltx::CHECKSUM_FLAG, |sum, (number, page)| {
                celld_ltx::CHECKSUM_FLAG | (sum ^ ltx::checksum_page(*number, page))
            })
    };
    let initial = checksum(&pages);
    let header = ltx::Header {
        version: ltx::VERSION,
        flags: 0,
        page_size: 4096,
        commit: pages.len() as u32,
        min_txid: TXID(1),
        max_txid: TXID(1),
        ..Default::default()
    };
    let dir = root.join("ltx/e1/0000");
    fs::create_dir_all(&dir)?;
    fs::write(
        dir.join(ltx::format_filename(TXID(1), TXID(1))),
        ltx::encode_file(&header, &pages, initial)?,
    )?;
    if image.is_some() {
        return Ok(());
    }
    let db = rusqlite::Connection::open(&file)?;
    db.execute_batch("DELETE FROM tokens; INSERT INTO tokens VALUES('fixture','after',4000000000)")?;
    drop(db);
    let updated = fs::read(file)?;
    let changes: Vec<_> = updated
        .chunks_exact(4096)
        .enumerate()
        .filter(|(i, page)| *page != pages[*i].1.as_slice())
        .map(|(i, page)| ((i + 1) as u32, page.to_vec()))
        .collect();
    let final_pages: Vec<_> = updated
        .chunks_exact(4096)
        .enumerate()
        .map(|(i, page)| ((i + 1) as u32, page.to_vec()))
        .collect();
    let next = ltx::Header {
        pre_apply_checksum: initial,
        min_txid: TXID(2),
        max_txid: TXID(2),
        ..header
    };
    fs::write(
        root.join(ltx::format_filename(TXID(2), TXID(2))),
        ltx::encode_file(&next, &changes, checksum(&final_pages))?,
    )?;
    Ok(())
}
