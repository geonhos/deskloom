use tempfile::TempDir;

use super::*;
use crate::goal::{GoalDetails, GoalStore, NewTask};
use crate::memo::MemoStore;
use crate::todo::{Day, TodoStore};

fn at(minute: i64) -> DateTime<Utc> {
    "2026-03-10T00:00:00Z".parse::<DateTime<Utc>>().unwrap() + chrono::Duration::minutes(minute)
}

struct Device {
    root: TempDir,
    sync: Sync,
}

impl Device {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let sync = Sync::open(root.path()).unwrap();
        Self { root, sync }
    }

    fn path(&self, path: &str) -> PathBuf {
        self.root.path().join(path)
    }

    fn write(&self, path: &str, content: &str) {
        let path = self.path(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn memos(&self) -> MemoStore {
        MemoStore::new(self.root.path())
    }

    fn todos(&self) -> TodoStore {
        TodoStore::new(self.root.path())
    }

    fn goals(&self) -> GoalStore {
        GoalStore::new(self.root.path())
    }

    fn bodies(&self) -> Vec<String> {
        let loaded = self.memos().load().unwrap();
        assert_eq!(loaded.failures, []);
        let mut bodies: Vec<_> = loaded.items.into_iter().map(|memo| memo.body).collect();
        bodies.sort();
        bodies
    }

    /// Every file of the user with its content.
    fn files(&self) -> BTreeMap<String, String> {
        let folders = FOLDERS.iter();
        let paths =
            folders.flat_map(|(folder, _)| list(self.root.path(), folder).unwrap_or_default());
        paths
            .map(|path| (path.clone(), fs::read_to_string(self.path(&path)).unwrap()))
            .collect()
    }
}

struct Setup {
    cloud: CloudFolder,
    _folder: TempDir,
}

impl Setup {
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        Self {
            cloud: CloudFolder(folder.path().to_owned()),
            _folder: folder,
        }
    }

    fn pass(&self, device: &mut Device, minute: i64) -> Outcome {
        let outcome = device.sync.pass(&self.cloud, at(minute)).unwrap();
        assert_eq!(outcome.failed, 0);
        outcome
    }

    /// Until nothing changes any more. Then all devices must have the same files.
    fn settle(&self, devices: &mut [&mut Device], minute: i64) {
        for _ in 0..6 {
            for device in devices.iter_mut() {
                self.pass(device, minute);
            }
        }
        for device in devices.iter_mut() {
            assert_eq!(self.pass(device, minute).changed, 0);
        }
        for pair in devices.windows(2) {
            assert_eq!(pair[0].files(), pair[1].files());
        }
    }
}

#[test]
fn what_each_device_had_before_is_on_both_after_the_first_passes() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.memos().create("맥", at(0)).unwrap();
    mac.todos().add("할 일", None, None, at(0)).unwrap();
    phone.memos().create("폰", at(0)).unwrap();

    setup.settle(&mut [&mut mac, &mut phone], 1);

    assert_eq!(phone.bodies(), ["맥", "폰"]);
    assert_eq!(phone.todos().load().unwrap().items.len(), 1);
}

#[test]
fn a_change_a_deletion_and_a_restore_reach_the_other_device() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let mut memo = mac.memos().create("하나", at(0)).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 1);

    memo.body = "둘".into();
    mac.memos().save(&memo, at(2)).unwrap();
    setup.pass(&mut mac, 2);
    assert_eq!(setup.pass(&mut phone, 2).changed, 1);
    assert_eq!(phone.bodies(), ["둘"]);

    let on_phone = phone.memos().load().unwrap().items.remove(0);
    phone.memos().trash(&on_phone, at(3)).unwrap();
    setup.settle(&mut [&mut phone, &mut mac], 3);
    assert_eq!(mac.bodies(), [""; 0]);
    let trashed = mac.memos().load_trash().unwrap().items.remove(0);
    assert_eq!(trashed.memo().body, "둘");

    mac.memos().restore(&trashed).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 4);
    assert_eq!(phone.bodies(), ["둘"]);
    assert_eq!(phone.memos().load_trash().unwrap().items.len(), 0);
}

#[test]
fn a_pass_without_changes_writes_nothing() {
    struct ReadOnly<'a>(&'a CloudFolder);
    impl Cloud for ReadOnly<'_> {
        fn list(&self) -> io::Result<Vec<CloudFile>> {
            self.0.list()
        }
        fn read(&self, name: &str) -> io::Result<Vec<u8>> {
            panic!("{name} was read again")
        }
        fn write(&self, name: &str, _: &[u8]) -> io::Result<()> {
            panic!("{name} was written again")
        }
    }
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.memos().create("하나", at(0)).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 1);
    let cloud = ReadOnly(&setup.cloud);
    assert_eq!(mac.sync.pass(&cloud, at(2)).unwrap(), Outcome::default());
    assert_eq!(phone.sync.pass(&cloud, at(2)).unwrap(), Outcome::default());
}

#[test]
fn both_texts_stay_when_a_memo_was_changed_on_two_devices() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.memos().create("처음", at(0)).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 1);

    for (device, body) in [(&mac, "맥에서"), (&phone, "폰에서")] {
        let mut memo = device.memos().load().unwrap().items.remove(0);
        memo.body = body.into();
        device.memos().save(&memo, at(2)).unwrap();
    }
    // Both find the conflict at the same time.
    mac.sync.find_changes(at(2)).unwrap();
    phone.sync.find_changes(at(3)).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 4);

    assert_eq!(mac.bodies(), ["맥에서", "폰에서"]);
    let memos = mac.memos().load().unwrap().items;
    assert_ne!(memos[0].id(), memos[1].id());
    let copy = memos.iter().find(|memo| memo.body == "맥에서").unwrap();
    assert_eq!(
        copy.title.as_deref(),
        Some("맥에서 (다른 기기에서 고친 내용)")
    );
}

#[test]
fn three_devices_that_changed_one_memo_agree_and_lose_no_text() {
    let setup = Setup::new();
    let (mut a, mut b, mut c) = (Device::new(), Device::new(), Device::new());
    a.write("memos/a.md", "처음");
    setup.settle(&mut [&mut a, &mut b, &mut c], 1);
    for (device, text) in [(&a, "하나"), (&b, "둘"), (&c, "셋")] {
        device.write("memos/a.md", text);
    }
    setup.settle(&mut [&mut b, &mut a, &mut c], 2);
    for text in ["하나", "둘", "셋"] {
        assert!(a.bodies().iter().any(|body| body == text), "{text}");
    }
}

#[test]
fn a_change_counts_more_than_a_deletion_on_another_device() {
    for deletes_first in [true, false] {
        let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
        mac.write("memos/a.md", "처음");
        setup.settle(&mut [&mut mac, &mut phone], 1);
        fs::remove_file(mac.path("memos/a.md")).unwrap();
        phone.write("memos/a.md", "고침");
        match deletes_first {
            true => setup.settle(&mut [&mut mac, &mut phone], 2),
            false => setup.settle(&mut [&mut phone, &mut mac], 2),
        }
        assert_eq!(mac.bodies(), ["고침"]);
    }
}

#[test]
fn a_deleted_copy_of_a_conflict_does_not_come_back() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/a.md", "맥");
    phone.write("memos/a.md", "폰");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    assert_eq!(mac.files().len(), 2);
    let copy = mac.files().into_keys().find(|path| path != "memos/a.md");
    fs::remove_file(mac.path(&copy.unwrap())).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 2);
    assert_eq!(phone.files().len(), 1);
}

#[test]
fn a_todo_done_on_one_device_and_renamed_on_another_stays_twice_and_one_done_on_both_does_not() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let renamed = mac.todos().add("우유", None, None, at(0)).unwrap().id();
    let done = mac.todos().add("빵", None, None, at(0)).unwrap().id();
    setup.settle(&mut [&mut mac, &mut phone], 1);
    mac.todos().edit(renamed, "두유", None).unwrap();
    phone.todos().complete(renamed, at(2)).unwrap();
    mac.todos().complete(done, at(2)).unwrap();
    phone.todos().complete(done, at(3)).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 4);

    let loaded = mac.todos().load().unwrap();
    assert_eq!(loaded.failures, []);
    let mut titles: Vec<_> = loaded.items.into_iter().map(|todo| todo.title).collect();
    titles.sort();
    assert_eq!(titles.len(), 3, "{titles:?}");
    assert!(titles.iter().any(|title| title.starts_with("우유")));
    assert!(titles.iter().any(|title| title.starts_with("두유")));
}

#[test]
fn the_tasks_of_a_goal_from_two_devices_end_up_in_one_goal() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let day = |text| Day::parse(text).unwrap();
    let task = |title: &str| NewTask {
        week: day("2026-03-09"),
        title: title.into(),
    };
    let details = GoalDetails {
        title: "마라톤".into(),
        end: day("2026-04-30"),
    };
    let goal = mac
        .goals()
        .create(&details, &[task("하나"), task("둘")], at(0))
        .unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 1);
    let [one, two] = [0, 1].map(|index: usize| goal.tasks()[index].id());
    mac.goals().complete_task(goal.id(), one, at(2)).unwrap();
    phone.goals().complete_task(goal.id(), two, at(2)).unwrap();
    phone.goals().add_task(goal.id(), &task("셋")).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 3);

    let loaded = mac.goals().load().unwrap();
    assert_eq!((loaded.items.len(), loaded.failures.len()), (1, 0));
    let tasks = loaded.items[0].tasks();
    let done = tasks.iter().filter(|task| task.completed_at().is_some());
    assert_eq!((tasks.len(), done.count()), (3, 2));
}

#[test]
fn nothing_is_deleted_when_the_cloud_folder_is_emptied_or_a_folder_of_the_root_is_gone() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/a.md", "가");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    for entry in fs::read_dir(&setup.cloud.0).unwrap() {
        fs::remove_dir_all(entry.unwrap().path()).unwrap();
    }
    setup.settle(&mut [&mut mac, &mut phone], 2);
    assert_eq!(phone.bodies(), ["가"]);

    fs::remove_dir_all(phone.path("memos")).unwrap();
    assert!(matches!(
        phone.sync.pass(&setup.cloud, at(3)),
        Err(SyncError::Root(_))
    ));
    setup.pass(&mut mac, 3);
    assert_eq!(mac.bodies(), ["가"]);

    fs::remove_dir_all(&setup.cloud.0).unwrap();
    assert!(matches!(
        mac.sync.pass(&setup.cloud, at(3)),
        Err(SyncError::Cloud(_))
    ));
    assert_eq!(mac.bodies(), ["가"]);
}

#[test]
fn a_file_that_cannot_be_read_is_neither_deleted_nor_replaced() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/a.md", "가");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    fs::write(mac.path("memos/a.md"), [0xff]).unwrap();
    phone.write("memos/a.md", "나");
    setup.pass(&mut phone, 2);
    let outcome = mac.sync.pass(&setup.cloud, at(2)).unwrap();
    assert_eq!((outcome.changed, outcome.failed), (0, 1));
    assert_eq!(fs::read(mac.path("memos/a.md")).unwrap(), [0xff]);
    setup.pass(&mut phone, 3);
    assert_eq!(phone.bodies(), ["나"]);
}

#[test]
fn a_record_cannot_name_a_file_elsewhere() {
    for path in [
        "../outside.md",
        "memos/../../outside.md",
        "/outside.md",
        "settings.json",
        "sync/state.json",
        "memos/.hidden.md",
        "memos/a.sh",
        "memos//a.md",
        "todos/b/a.json",
        "memos",
    ] {
        assert!(!is_synced(path), "{path}");
        let (setup, mut mac) = (Setup::new(), Device::new());
        let record = Record {
            format: FORMAT,
            path: path.into(),
            version: BTreeMap::from([("x".into(), 1)]),
            changed_at: at(0),
            content: Some("x".into()),
        };
        let name = format!("{}/{}", Uuid::new_v4(), record_name(path));
        let data = serde_json::to_vec(&record).unwrap();
        setup.cloud.write(&name, &data).unwrap();
        let outcome = mac.sync.pass(&setup.cloud, at(1)).unwrap();
        assert_eq!((outcome.changed, outcome.failed), (0, 1));
    }
}

#[test]
fn a_device_set_back_to_a_backup_gets_the_newer_files_again() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    phone.write("memos/a.md", "옛것");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    let state = fs::read(phone.path(STATE)).unwrap();
    phone.write("memos/a.md", "새것");
    setup.pass(&mut phone, 2);

    fs::write(phone.path(STATE), state).unwrap();
    phone.write("memos/a.md", "옛것");
    phone.sync = Sync::open(phone.root.path()).unwrap();
    setup.settle(&mut [&mut phone, &mut mac], 3);
    assert_eq!(phone.bodies(), ["새것"]);
    assert_eq!(mac.bodies(), ["새것"]);
}

#[test]
fn what_is_still_in_the_cloud_is_waited_for() {
    struct Away<'a>(&'a CloudFolder);
    impl Cloud for Away<'_> {
        fn list(&self) -> io::Result<Vec<CloudFile>> {
            let mut files = self.0.list()?;
            files.iter_mut().for_each(|file| file.is_ready = false);
            Ok(files)
        }
        fn read(&self, _: &str) -> io::Result<Vec<u8>> {
            unreachable!()
        }
        fn write(&self, name: &str, data: &[u8]) -> io::Result<()> {
            self.0.write(name, data)
        }
    }
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/a.md", "가");
    setup.pass(&mut mac, 1);
    let outcome = phone.sync.pass(&Away(&setup.cloud), at(1)).unwrap();
    assert_eq!((outcome.changed, outcome.waiting), (0, 1));
    setup.pass(&mut phone, 2);
    assert_eq!(phone.bodies(), ["가"]);
}

#[test]
fn what_a_device_knows_survives_a_restart_and_reaches_another_folder() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/a.md", "가");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    fs::remove_file(mac.path("memos/a.md")).unwrap();
    mac.sync = Sync::open(mac.root.path()).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 2);
    assert_eq!(phone.files().len(), 0);

    mac.write("memos/b.md", "나");
    setup.settle(&mut [&mut mac, &mut phone], 3);
    let (other, mut pad) = (Setup::new(), Device::new());
    mac.sync.publish_all();
    other.settle(&mut [&mut mac, &mut pad], 4);
    assert_eq!(pad.bodies(), ["나"]);
}

#[test]
fn a_memo_moves_into_a_folder_and_out_again() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/회의.md", "---\nid: a\nmy key: 1\n---\n글");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    fs::create_dir_all(mac.path("memos/일/2026")).unwrap();
    fs::rename(
        mac.path("memos/회의.md"),
        mac.path("memos/일/2026/새 이름.md"),
    )
    .unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 2);
    let paths: Vec<_> = phone.files().into_keys().collect();
    assert_eq!(paths, ["memos/일/2026/새 이름.md"]);

    fs::rename(phone.path(&paths[0]), phone.path("memos/회의.md")).unwrap();
    setup.settle(&mut [&mut phone, &mut mac], 3);
    assert!(!mac.path("memos/일").exists());
    assert!(mac.path("memos").exists());
}

#[test]
fn a_memo_moved_on_one_device_and_changed_on_another_keeps_its_id_for_one_file() {
    for moves_first in [true, false] {
        let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
        mac.write("memos/a.md", "---\nid: a\n---\n처음");
        setup.settle(&mut [&mut mac, &mut phone], 1);
        fs::rename(mac.path("memos/a.md"), mac.path("memos/b.md")).unwrap();
        phone.write("memos/a.md", "---\nid: a\n---\n고침");
        match moves_first {
            true => setup.settle(&mut [&mut mac, &mut phone], 2),
            false => setup.settle(&mut [&mut phone, &mut mac], 2),
        }
        assert_eq!(mac.bodies(), ["고침", "처음"]);
        let memos = mac.memos().load().unwrap().items;
        assert_ne!(memos[0].id(), memos[1].id());
        assert!(mac.path("memos/b.md").exists() && !mac.path("memos/a.md").exists());
    }
}

#[test]
fn two_memos_with_one_name_stay_as_they_are_under_two_names() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let [one, two] = ["---\nid: a\n---\n같은 글", "---\nid: b\n---\n같은 글"];
    mac.write("memos/회의.md", one);
    phone.write("memos/회의.md", two);
    setup.settle(&mut [&mut mac, &mut phone], 1);
    let mut contents: Vec<_> = mac.files().into_values().collect();
    contents.sort();
    assert_eq!(contents, [one, two]);
}

#[test]
fn a_memo_can_get_a_name_that_differs_only_in_case() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/note.md", "---\nid: a\n---\n글");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    fs::rename(mac.path("memos/note.md"), mac.path("memos/Note.md")).unwrap();
    setup.settle(&mut [&mut mac, &mut phone], 2);
    assert_eq!(
        phone.files().into_keys().collect::<Vec<_>>(),
        ["memos/Note.md"]
    );
}

#[test]
fn nothing_is_written_through_a_symbolic_link() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let outside = tempfile::tempdir().unwrap();
    fs::create_dir(phone.path("memos")).unwrap();
    std::os::unix::fs::symlink(outside.path(), phone.path("memos/일")).unwrap();
    mac.write("memos/일/a.md", "가");
    setup.pass(&mut mac, 1);
    assert_eq!(phone.sync.pass(&setup.cloud, at(1)).unwrap().failed, 1);
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn two_memos_whose_names_differ_only_in_case_both_stay() {
    for mac_first in [true, false] {
        let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
        mac.write("memos/Note.md", "---\nid: a\n---\n하나");
        phone.write("memos/note.md", "---\nid: b\n---\n둘");
        match mac_first {
            true => setup.settle(&mut [&mut mac, &mut phone], 1),
            false => setup.settle(&mut [&mut phone, &mut mac], 1),
        }
        assert_eq!(mac.bodies(), ["둘", "하나"]);
        assert_eq!(mac.files()["memos/Note.md"], "---\nid: a\n---\n하나");
    }
}

/// On a Mac the two folders are one. Elsewhere this only checks that both memos stay.
#[test]
fn folders_whose_names_differ_only_in_case_do_not_bounce() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/Work/a.md", "---\nid: a\n---\n하나");
    phone.write("memos/work/b.md", "---\nid: b\n---\n둘");
    for minute in 1..4 {
        for _ in 0..3 {
            setup.pass(&mut mac, minute);
            setup.pass(&mut phone, minute);
        }
    }
    assert_eq!(setup.pass(&mut mac, 4).changed, 0);
    assert_eq!(setup.pass(&mut phone, 4).changed, 0);
    assert_eq!((mac.files().len(), phone.files().len()), (2, 2));
    assert!(mac
        .sync
        .state
        .files
        .values()
        .all(|known| known.hash.is_some()));
}

#[test]
fn a_memo_renamed_on_two_devices_becomes_two_with_their_own_ids() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.write("memos/a.md", "---\nid: a\n---\n글");
    setup.settle(&mut [&mut mac, &mut phone], 1);
    fs::rename(mac.path("memos/a.md"), mac.path("memos/치과.md")).unwrap();
    setup.pass(&mut mac, 2);
    fs::rename(phone.path("memos/a.md"), phone.path("memos/병원.md")).unwrap();
    setup.settle(&mut [&mut phone, &mut mac], 3);
    let ids = |device: &Device| {
        let memos = device.memos().load().unwrap().items;
        let ids = memos.iter().map(|memo| memo.id().to_owned());
        ids.collect::<HashSet<_>>().len()
    };
    // The record of the deletion could still be on its way.
    assert_eq!(ids(&mac), 1);

    setup.settle(&mut [&mut phone, &mut mac], 9);
    assert_eq!(ids(&mac), 2);
    assert_eq!(mac.files()["memos/병원.md"], "---\nid: a\n---\n글");
    assert_eq!(mac.bodies(), ["글", "글"]);
}

#[test]
fn a_copy_that_the_user_made_on_one_device_keeps_its_id() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let content = "---\nid: a\n---\n글";
    mac.write("memos/a.md", content);
    mac.write("memos/a 복사본.md", content);
    setup.settle(&mut [&mut mac, &mut phone], 1);
    setup.settle(&mut [&mut mac, &mut phone], 60);
    assert!(mac.files().values().all(|file| file == content));
}

#[test]
fn pictures_go_to_every_device_as_they_are_and_only_once() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    let pictures = |device: &Device| PictureStore::new(device.root.path());
    let added: Vec<_> = (0..6_u8)
        .map(|number| {
            let data = [b"\xff\xd8\xff".as_slice(), &[number, 0xfe]].concat();
            (pictures(&mac).add(&data, at(0)).unwrap(), data)
        })
        .collect();
    mac.write("memos/attachments/mine.jpg", "not one of the app");

    setup.settle(&mut [&mut mac, &mut phone], 1);

    for (name, data) in &added {
        assert_eq!(
            pictures(&phone).read(name).unwrap().as_ref(),
            Some(data),
            "{name}"
        );
    }
    let in_cloud = || {
        let files = setup.cloud.list().unwrap();
        files
            .iter()
            .filter(|file| file.name.ends_with(".jpg"))
            .count()
    };
    assert_eq!(in_cloud(), 6);
    // It comes again, and no device loses it.
    fs::remove_file(phone.path(&format!("memos/attachments/{}", added[0].0))).unwrap();
    assert_eq!(setup.pass(&mut phone, 2).changed, 1);
    assert_eq!(in_cloud(), 6);
}

#[test]
fn a_damaged_picture_stops_nothing_else() {
    let (setup, mut mac, mut phone) = (Setup::new(), Device::new(), Device::new());
    mac.memos().create("맥", at(0)).unwrap();
    setup.pass(&mut mac, 1);
    let folder = setup.cloud.0.join(&mac.sync.state.device);
    fs::write(folder.join("20260310-00000000.jpg"), "text").unwrap();
    fs::write(folder.join("20260310-00000001.jpg"), b"\xff\xd8\xff\x00").unwrap();

    let outcome = phone.sync.pass(&setup.cloud, at(1)).unwrap();

    assert_eq!((outcome.changed, outcome.failed), (2, 1));
    assert_eq!(phone.bodies(), ["맥"]);
}
