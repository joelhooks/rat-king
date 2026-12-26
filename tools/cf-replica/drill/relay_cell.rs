use celld_ltx::{ltx, TXID};
use std::{env, error::Error, fs, path::Path, path::PathBuf};

const PAGE: usize = 4096;

type Pages = Vec<(u32, Vec<u8>)>;

fn read(file: &Path) -> Result<Pages, Box<dyn Error>> {
    Ok(fs::read(file)?
        .chunks_exact(PAGE)
        .zip(1..)
        .map(|(page, number)| (number, page.to_vec()))
        .collect())
}

fn checksum(pages: &Pages) -> u64 {
    pages
        .iter()
        .fold(celld_ltx::CHECKSUM_FLAG, |sum, (number, page)| {
            celld_ltx::CHECKSUM_FLAG | (sum ^ ltx::checksum_page(*number, page))
        })
}

fn commit(file: &Path, sql: &str) -> Result<(), Box<dyn Error>> {
    let db = rusqlite::Connection::open(file)?;
    db.execute_batch(sql)?;
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let root = PathBuf::from(env::args_os().nth(1).ok_or("directory")?);
    let step = env::args().nth(2).ok_or("seed or delta")?;
    let file = root.join("fixture.sqlite");
    let dir = root.join("ltx/e1/0000");
    let seed = dir.join(ltx::format_filename(TXID(1), TXID(1)));
    let delta = dir.join(ltx::format_filename(TXID(2), TXID(2)));

    if step == "seed" && !file.exists() {
        commit(
            &file,
            "PRAGMA page_size=4096;
             CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti));
             CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL);
             INSERT INTO tokens VALUES('fixture','original',100);",
        )?;
    }

    let pages = read(&file)?;
    let initial = checksum(&pages);
    let header = ltx::Header {
        version: ltx::VERSION,
        flags: 0,
        page_size: PAGE as u32,
        commit: pages.len() as u32,
        min_txid: TXID(1),
        max_txid: TXID(1),
        ..Default::default()
    };
    let baseline = ltx::encode_file(&header, &pages, initial)?;

    if step == "seed" && !seed.exists() {
        fs::create_dir_all(&dir)?;
        fs::write(seed, baseline)?;
        return Ok(());
    }

    if step != "delta" || delta.exists() || baseline != fs::read(seed)? {
        return Err("unexpected baseline or repeated transaction".into());
    }

    commit(
        &file,
        "BEGIN IMMEDIATE; DELETE FROM tokens; INSERT INTO tokens VALUES('fixture','after',100); COMMIT;",
    )?;
    let updated = read(&file)?;
    let changes: Pages = updated
        .iter()
        .filter(|page| !pages.contains(page))
        .cloned()
        .collect();
    let next = ltx::Header {
        pre_apply_checksum: initial,
        commit: updated.len() as u32,
        min_txid: TXID(2),
        max_txid: TXID(2),
        ..header
    };
    fs::write(delta, ltx::encode_file(&next, &changes, checksum(&updated))?)?;
    Ok(())
}
