use celld_ltx::{
    client::epochs::EpochChain, object_store::local::LocalFileSystem, restore, ObjectStoreClient,
    ObjectStoreConfig,
};
use std::{env, fs, path::PathBuf, sync::Arc};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if run().await.is_err() {
        eprintln!("CELL_RESTORE_FAILED");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args_os().skip(1);
    let root = PathBuf::from(args.next().ok_or("missing epoch root")?);
    let out = PathBuf::from(args.next().ok_or("missing destination")?);
    if out.try_exists()? || (root.is_dir() && root.join("retired.json").try_exists()?) {
        return Err("not a fresh restore".into());
    }
    if let Some(base) = args.next() {
        use celld_ltx::ltx;
        use std::io::{Seek, SeekFrom, Write};
        let previous = args
            .next()
            .ok_or("missing previous")?
            .into_string()
            .map_err(|_| "invalid cursor")?;
        let (old_epoch, old_tx) = previous.split_once(':').ok_or("invalid cursor")?;
        let epoch = args
            .next()
            .ok_or("missing epoch")?
            .into_string()
            .map_err(|_| "invalid epoch")?
            .parse::<u64>()?;
        let data = fs::read(&root)?;
        let header = ltx::decode_file(&data)?.header;
        if epoch < u64::from_str_radix(old_epoch, 16)?
            || header.min_txid.0
                != u64::from_str_radix(old_tx, 16)?
                    .checked_add(1)
                    .ok_or("overflow")?
            || root.file_name().and_then(|name| name.to_str())
                != Some(ltx::format_filename(header.min_txid, header.max_txid).as_str())
        {
            return Err("LTX discontinuity".into());
        }
        let source = fs::File::open(base)?;
        let mut dest = fs::File::create_new(&out)?;
        std::io::copy(&mut &source, &mut dest)?;
        let page_size = u64::from(header.page_size);
        for (number, page) in ltx::decode_file_pages(&data)? {
            if number == 0 || number > header.commit || page.len() as u64 != page_size {
                return Err("invalid page".into());
            }
            dest.seek(SeekFrom::Start(u64::from(number - 1) * page_size))?;
            dest.write_all(&page)?;
        }
        dest.set_len(u64::from(header.commit) * page_size)?;
        dest.sync_all()?;
        println!("{epoch:016x}:{:016x}", header.max_txid.0);
        return Ok(());
    }
    let store = Arc::new(LocalFileSystem::new_with_prefix(&root)?);
    let mut epochs = Vec::new();
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        let path = entry
            .file_name()
            .into_string()
            .map_err(|_| "invalid path")?;
        let epoch = path
            .strip_prefix('e')
            .ok_or("unknown object")?
            .parse::<u64>()?;
        if !entry.file_type()?.is_dir() || path != format!("e{epoch}") {
            return Err("invalid epoch".into());
        }
        epochs.push((
            epoch,
            ObjectStoreClient::with_store(
                ObjectStoreConfig {
                    path,
                    ..Default::default()
                },
                store.clone(),
            ),
        ));
    }
    let chain = EpochChain::build(epochs).await?;
    let txid = chain.max_txid();
    let epoch = chain
        .spans()
        .into_iter()
        .map(|s| s.0)
        .max()
        .ok_or("empty")?;
    if txid.0 == 0 {
        return Err("empty".into());
    }
    restore(&chain, out, txid).await?;
    println!("{epoch:016x}:{:016x}", txid.0);
    Ok(())
}
