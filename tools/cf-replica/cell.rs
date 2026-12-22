use celld_ltx::{ltx, Db, TXID};
use std::{env, error::Error, fs, path::Path};

fn capture(file: &Path, db: &mut Db, sql: &str, out: &Path) -> Result<(), Box<dyn Error>> {
    let writer = rusqlite::Connection::open(file)?;
    writer.execute_batch(sql)?;
    db.sync()?;
    fs::create_dir_all(out)?;
    let local = db.ltx_path(0, TXID(1), TXID(1));
    for entry in fs::read_dir(Path::new(&local).parent().ok_or("level")?)? {
        let entry = entry?;
        let to = out.join(entry.file_name());
        if !to.try_exists()? {
            fs::copy(entry.path(), to)?;
        }
    }
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let [root, seed, fenced, successor] = args.as_slice() else {
        return Err("directory and three statements".into());
    };
    let root = Path::new(root);
    let first = root.join("ltx/e1/0000");
    let old = root.join("old.sqlite");
    drop(rusqlite::Connection::open(&old)?);
    let mut db = Db::open(&old)?;
    capture(&old, &mut db, seed, &first)?;

    let name = ltx::format_filename(TXID(1), TXID(1));
    let image = ltx::decode_database_image(&fs::read(first.join(name))?)?;
    let new = root.join("new.sqlite");
    fs::write(&new, &image)?;
    capture(&old, &mut db, fenced, &first)?;

    let mut db = Db::open(&new)?;
    let commit = u32::try_from(image.len() / db.page_size() as usize)?;
    let marker = db.seed_continuation(TXID(2), commit)?;
    let second = root.join("ltx/e2/0000");
    fs::create_dir_all(&second)?;
    fs::write(
        second.join(ltx::format_filename(TXID(2), TXID(2))),
        marker,
    )?;
    capture(&new, &mut db, successor, &second)?;
    Ok(())
}
